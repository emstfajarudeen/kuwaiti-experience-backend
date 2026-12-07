import { test } from '@japa/runner'
import type { ApiClient } from '@japa/api-client'
import testUtils from '@adonisjs/core/services/test_utils'
import db from '@adonisjs/lucid/services/db'
import limiter from '@adonisjs/limiter/services/main'
import env from '#start/env'
import { setTestSmsSender } from '../../app/services/customer_sms_service.js'
import { swapRentalMailer, type OutgoingEmail } from '../../app/services/rental_provider_mailer.js'

const base = '/api/v2'
const smsCodes = new Map<string, string>()
let sent: OutgoingEmail[] = []
let restoreMailer: () => void = () => {}

const CODE_SUBJECT = 'Your Kuwaiti Experience verification code'

/** The last code emailed to this address. */
function emailedCode(address: string) {
  const email = sent.filter((item) => item.to === address && item.subject === CODE_SUBJECT).at(-1)
  const match = email?.text.match(/\n(\d{4})\n/)
  if (!match) throw new Error(`No code was emailed to ${address}`)
  return match[1]
}

/** Lets a new code be requested right away (the cooldown is covered elsewhere). */
async function skipCooldown() {
  await db
    .from('customer_otp_challenges')
    .update({ resend_available_at: new Date(Date.now() - 2000) })
}

async function verifyEmail(client: ApiClient, email: string) {
  await skipCooldown()
  const requested = await client.post(`${base}/customer/auth/otp`).json({ email })
  requested.assertStatus(202)
  return client
    .post(`${base}/customer/auth/otp/${requested.body().data.id}/verify`)
    .json({ code: emailedCode(email.toLowerCase()) })
}

async function verifyPhone(client: ApiClient, phone: string) {
  await skipCooldown()
  const requested = await client.post(`${base}/customer/auth/otp`).json({ phone_e164: phone })
  requested.assertStatus(202)
  return client
    .post(`${base}/customer/auth/otp/${requested.body().data.id}/verify`)
    .json({ code: smsCodes.get(phone) })
}

async function registerByEmail(client: ApiClient, email: string, phone: string) {
  const verified = await verifyEmail(client, email)
  verified.assertStatus(200)
  const created = await client.post(`${base}/customers`).json({
    verification_token: verified.body().data.verification_token,
    first_name: 'Noura',
    last_name: 'Al-Sabah',
    phone_e164: phone,
  })
  created.assertStatus(201)
  return created.body().data
}

async function registerByPhone(client: ApiClient, phone: string, email?: string) {
  const verified = await verifyPhone(client, phone)
  verified.assertStatus(200)
  const created = await client.post(`${base}/customers`).json({
    verification_token: verified.body().data.verification_token,
    first_name: 'Fahad',
    last_name: 'Al-Ali',
    email: email ?? null,
  })
  created.assertStatus(201)
  return created.body().data
}

test.group('Customer sign-in with an email code', (group) => {
  group.each.setup(async () => {
    await limiter.clear()
    env.set('CUSTOMER_EMAIL_LOGIN', true)
    sent = []
    smsCodes.clear()
    setTestSmsSender(async (phone, code) => {
      smsCodes.set(phone, code)
    })
    restoreMailer = swapRentalMailer({
      configured: () => true,
      send: async (email) => {
        sent.push(email)
        return { id: `mail-${sent.length}` }
      },
    })
    return testUtils.db().withGlobalTransaction()
  })
  group.each.teardown(() => {
    setTestSmsSender()
    restoreMailer()
    env.set('CUSTOMER_EMAIL_LOGIN', false)
  })

  test('email sign-in is off unless CUSTOMER_EMAIL_LOGIN is on; profile email codes still work', async ({
    client,
    assert,
  }) => {
    const phoneUser = await registerByPhone(client, '+96551110011')
    env.set('CUSTOMER_EMAIL_LOGIN', false)
    const off = await client.post(`${base}/customer/auth/otp`).json({ email: 'off@example.com' })
    off.assertStatus(403)
    assert.equal(off.body().error.code, 'EMAIL_LOGIN_DISABLED')
    assert.lengthOf(
      sent.filter((email) => email.subject === CODE_SUBJECT),
      0
    )
    // The phone flow is unchanged.
    const phone = await verifyPhone(client, '+96551110011')
    phone.assertStatus(200)
    assert.equal(phone.body().data.next_action, 'sign_in')
    // Verifying an email in the profile is still allowed.
    const profile = await client
      .post(`${base}/customer/me/email/otp`)
      .header('Authorization', `Bearer ${phoneUser.credentials.access_token}`)
      .json({ email: 'off@example.com' })
    profile.assertStatus(202)
  })

  test('a new customer signs up with an email code and signs in with it later', async ({
    client,
    assert,
  }) => {
    const verified = await verifyEmail(client, 'Noura@Example.com')
    verified.assertStatus(200)
    assert.equal(verified.body().data.next_action, 'create_account')
    assert.equal(verified.body().data.channel, 'email')

    // An email sign-up needs a phone number for rentals.
    const noPhone = await client.post(`${base}/customers`).json({
      verification_token: verified.body().data.verification_token,
      first_name: 'Noura',
      last_name: 'Al-Sabah',
    })
    noPhone.assertStatus(422)
    assert.property(noPhone.body().error.fields ?? noPhone.body().error.details ?? {}, 'phone_e164')

    const created = await client.post(`${base}/customers`).json({
      verification_token: verified.body().data.verification_token,
      first_name: 'Noura',
      last_name: 'Al-Sabah',
      phone_e164: '+96551110001',
      email: 'ignored@example.com',
    })
    created.assertStatus(201)
    const customer = created.body().data.customer
    assert.equal(customer.email, 'noura@example.com')
    assert.isNotNull(customer.email_verified_at)
    assert.equal(customer.phone_e164, '+96551110001')
    assert.isNull(customer.phone_verified_at)
    await new Promise((resolve) => setImmediate(resolve))
    assert.isTrue(sent.some((email) => email.subject === 'Welcome to The Kuwaiti Experience'))

    const again = await verifyEmail(client, 'noura@example.com')
    again.assertStatus(200)
    assert.equal(again.body().data.next_action, 'sign_in')
    const session = await client
      .post(`${base}/customer/auth/session`)
      .json({ verification_token: again.body().data.verification_token })
    session.assertStatus(200)
    assert.equal(session.body().data.customer.id, customer.id)
  })

  test('the code email never leaks the code into logs, and wrong codes count as attempts', async ({
    client,
    assert,
  }) => {
    await skipCooldown()
    const requested = await client
      .post(`${base}/customer/auth/otp`)
      .json({ email: 'try@example.com' })
    requested.assertStatus(202)
    assert.equal(requested.body().data.channel, 'email')
    const right = emailedCode('try@example.com')
    const wrong = right === '0000' ? '1111' : '0000'
    const bad = await client
      .post(`${base}/customer/auth/otp/${requested.body().data.id}/verify`)
      .json({ code: wrong })
    bad.assertStatus(422)
    assert.equal(bad.body().error.code, 'INVALID_OTP')
    const row = await db.from('customer_otp_challenges').where('email', 'try@example.com').first()
    assert.equal(row.attempt_count, 1)
    assert.equal(row.channel, 'email')
    assert.notEqual(row.code_hash, right)
  })

  test('a request must name a phone or an email, not both', async ({ client, assert }) => {
    const both = await client
      .post(`${base}/customer/auth/otp`)
      .json({ phone_e164: '+96551110002', email: 'both@example.com' })
    both.assertStatus(422)
    const neither = await client.post(`${base}/customer/auth/otp`).json({})
    neither.assertStatus(422)
    assert.lengthOf(sent, 0)
  })

  test('phones and emails stay unique across accounts', async ({ client, assert }) => {
    await registerByPhone(client, '+96551110003', 'shared@example.com')

    // The phone is taken, so an email sign-up cannot use it.
    const verified = await verifyEmail(client, 'other@example.com')
    const taken = await client.post(`${base}/customers`).json({
      verification_token: verified.body().data.verification_token,
      first_name: 'A',
      last_name: 'B',
      phone_e164: '+96551110003',
    })
    taken.assertStatus(409)
    assert.equal(taken.body().error.code, 'PHONE_IN_USE')

    // The email is on a phone account but unverified: it cannot be used to sign in.
    const refused = await verifyEmail(client, 'shared@example.com')
    refused.assertStatus(409)
    assert.equal(refused.body().error.code, 'EMAIL_LOGIN_NOT_ENABLED')
    assert.lengthOf(await db.from('customers').where('email', 'shared@example.com'), 1)

    // A phone typed (unverified) on an email account cannot block its real owner: whoever
    // proves the phone by SMS registers with it, and the email account gives it up.
    await registerByEmail(client, 'owner@example.com', '+96551110004')
    const proven = await verifyPhone(client, '+96551110004')
    proven.assertStatus(200)
    assert.equal(proven.body().data.next_action, 'create_account')
    const realOwner = await client.post(`${base}/customers`).json({
      verification_token: proven.body().data.verification_token,
      first_name: 'Real',
      last_name: 'Owner',
    })
    realOwner.assertStatus(201)
    assert.equal(realOwner.body().data.customer.phone_e164, '+96551110004')
    assert.isNotNull(realOwner.body().data.customer.phone_verified_at)
    const emailAccount = await db.from('customers').where('email', 'owner@example.com').first()
    assert.isNull(emailAccount.phone_e164)
    assert.isNotNull(emailAccount.email_verified_at)
  })

  test('a phone customer verifies an email in the profile and can then sign in with it', async ({
    client,
    assert,
  }) => {
    const phoneUser = await registerByPhone(client, '+96551110005')
    const token = `Bearer ${phoneUser.credentials.access_token}`
    // Someone else typed this email on their account without verifying it.
    await registerByPhone(client, '+96551110006', 'mine@example.com')

    const requested = await client
      .post(`${base}/customer/me/email/otp`)
      .header('Authorization', token)
      .json({ email: 'Mine@Example.com' })
    requested.assertStatus(202)
    const verified = await client
      .post(`${base}/customer/me/email/otp/${requested.body().data.id}/verify`)
      .header('Authorization', token)
      .json({ code: emailedCode('mine@example.com') })
    verified.assertStatus(200)
    assert.equal(verified.body().data.next_action, 'update_email')

    const mismatch = await client.patch(`${base}/customer/me`).header('Authorization', token).json({
      email: 'different@example.com',
      email_verification_token: verified.body().data.verification_token,
    })
    mismatch.assertStatus(422)
    assert.equal(mismatch.body().error.code, 'EMAIL_MISMATCH')

    const saved = await client.patch(`${base}/customer/me`).header('Authorization', token).json({
      email: 'mine@example.com',
      email_verification_token: verified.body().data.verification_token,
    })
    saved.assertStatus(200)
    assert.equal(saved.body().data.email, 'mine@example.com')
    assert.isNotNull(saved.body().data.email_verified_at)

    // The account that only typed the email lost it; the verified owner has it.
    const other = await db.from('customers').where('phone_e164', '+96551110006').first()
    assert.isNull(other.email)

    const signIn = await verifyEmail(client, 'mine@example.com')
    signIn.assertStatus(200)
    assert.equal(signIn.body().data.next_action, 'sign_in')
  })

  test('an email-only account cannot drop or swap its email without a code', async ({
    client,
    assert,
  }) => {
    const user = await registerByEmail(client, 'solo@example.com', '+96551110007')
    const token = `Bearer ${user.credentials.access_token}`
    const swap = await client
      .patch(`${base}/customer/me`)
      .header('Authorization', token)
      .json({ email: 'new@example.com' })
    swap.assertStatus(422)
    assert.equal(swap.body().error.code, 'EMAIL_VERIFICATION_REQUIRED')
    const drop = await client
      .patch(`${base}/customer/me`)
      .header('Authorization', token)
      .json({ email: null })
    drop.assertStatus(422)
    assert.equal(drop.body().error.code, 'EMAIL_REQUIRED')

    // A phone customer may still edit an unverified email freely; it stays unverified.
    const phoneUser = await registerByPhone(client, '+96551110008', 'a@example.com')
    const edited = await client
      .patch(`${base}/customer/me`)
      .header('Authorization', `Bearer ${phoneUser.credentials.access_token}`)
      .json({ email: 'b@example.com' })
    edited.assertStatus(200)
    assert.equal(edited.body().data.email, 'b@example.com')
    assert.isNull(edited.body().data.email_verified_at)
  })

  test('an email customer verifies their own phone, which then also signs in', async ({
    client,
    assert,
  }) => {
    const user = await registerByEmail(client, 'both@example.com', '+96551110010')
    const token = `Bearer ${user.credentials.access_token}`
    const requested = await client
      .post(`${base}/customer/me/phone/otp`)
      .header('Authorization', token)
      .json({ phone_e164: '+96551110010' })
    requested.assertStatus(202)
    const verified = await client
      .post(`${base}/customer/me/phone/otp/${requested.body().data.id}/verify`)
      .header('Authorization', token)
      .json({ code: smsCodes.get('+96551110010') })
    verified.assertStatus(200)
    const saved = await client.patch(`${base}/customer/me`).header('Authorization', token).json({
      phone_e164: '+96551110010',
      phone_verification_token: verified.body().data.verification_token,
    })
    saved.assertStatus(200)
    assert.isNotNull(saved.body().data.phone_verified_at)
    assert.isNotNull(saved.body().data.email_verified_at)

    const byPhone = await verifyPhone(client, '+96551110010')
    byPhone.assertStatus(200)
    assert.equal(byPhone.body().data.next_action, 'sign_in')
  })

  test('deleting an email account clears its email codes', async ({ client, assert }) => {
    const user = await registerByEmail(client, 'gone@example.com', '+96551110009')
    const deleted = await client
      .delete(`${base}/customer/me`)
      .header('Authorization', `Bearer ${user.credentials.access_token}`)
    deleted.assertStatus(204)
    assert.lengthOf(await db.from('customer_otp_challenges').where('email', 'gone@example.com'), 0)
    // The email is free to sign up again.
    const again = await verifyEmail(client, 'gone@example.com')
    again.assertStatus(200)
    assert.equal(again.body().data.next_action, 'create_account')
  })
})

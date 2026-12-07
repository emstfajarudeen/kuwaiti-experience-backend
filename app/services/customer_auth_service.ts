import {
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto'
import db from '@adonisjs/lucid/services/db'
import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import { customer, iso } from '../serializers/customer.js'
import { ApiError } from './api_error.js'
import { sendCustomerWelcomeEmail } from './rental_provider_mailer.js'
import {
  TWILIO_CODE,
  assertSmsConfigured,
  checkTwilioCode,
  fixedOtpEnabled,
  otpProvider,
  otpSecret,
  sendSms,
} from './customer_sms_service.js'
import { eraseProfilePhoto } from './customer_photo_service.js'
import { assertEmailOtpConfigured, emailLoginEnabled, sendOtpEmail } from './customer_email_otp.js'
import { recountComments, recountVideos } from './video_counter_service.js'

type Row = Record<string, any>

const digest = (token: string) => createHash('sha256').update(token).digest('hex')
const opaque = (prefix: string) => `${prefix}_${randomBytes(48).toString('base64url')}`
const codeHash = (id: string, code: string) =>
  createHmac('sha256', otpSecret()).update(`${id}:${code}`).digest('hex')
const future = (seconds: number) => new Date(Date.now() + seconds * 1000)
const expired = (value: string | Date) => new Date(value).getTime() <= Date.now()
const ACCESS_SECONDS = 900
const SESSION_SECONDS = 7 * 86400

/** Who a code is for: a phone number (SMS) or an email address. */
export type OtpTarget = { phone_e164: string } | { email: string }
type Channel = 'phone' | 'email'

const IDENTIFIER = {
  phone: { column: 'phone_e164', verified: 'phone_verified_at' },
  email: { column: 'email', verified: 'email_verified_at' },
} as const

/** Signing in with an email that another account holds unverified is refused. */
const emailLoginNotEnabled = () =>
  new ApiError(
    409,
    'EMAIL_LOGIN_NOT_ENABLED',
    'This email is on an account that signs in with a phone number. Sign in with your phone, then verify your email in your profile.'
  )

export async function requestOtp(
  target?: OtpTarget,
  challengeId?: string,
  identity?: CustomerIdentity
) {
  const phone = target && 'phone_e164' in target ? target.phone_e164 : undefined
  const email = target && 'email' in target ? target.email.toLowerCase() : undefined
  // A resend continues the stored challenge on its own channel.
  const stored =
    email || phone
      ? null
      : await db
          .from('customer_otp_challenges')
          .where('id', challengeId ?? '')
          .select('channel')
          .first()
  const channel: Channel = email ? 'email' : phone ? 'phone' : (stored?.channel ?? 'phone')
  if (channel === 'email') {
    // Email sign-in stays off until the app supports it (CUSTOMER_EMAIL_LOGIN=true).
    // Verifying an email from the profile is always allowed.
    if (!identity && !emailLoginEnabled())
      throw new ApiError(403, 'EMAIL_LOGIN_DISABLED', 'Sign in with your phone number')
    assertEmailOtpConfigured()
  } else assertSmsConfigured()
  if (identity && Date.now() - new Date(identity.authenticated_at).getTime() > 600000) {
    throw new ApiError(
      403,
      'REAUTHENTICATION_REQUIRED',
      channel === 'email'
        ? 'Sign in again before changing your email'
        : 'Verify your current phone again before changing it'
    )
  }
  const fixedOtp = fixedOtpEnabled()
  // With Twilio Verify, Twilio makes, sends and checks SMS codes; we keep the challenge and limits.
  // Email codes are always ours.
  const viaTwilio = channel === 'phone' && otpProvider() === 'twilio'
  const sendWindowMs = fixedOtp ? 60000 : 3600000
  const sendLimit = fixedOtp ? 10 : 5
  const purpose = identity ? (channel === 'email' ? 'email_change' : 'phone_change') : 'sign_in'
  let code = fixedOtp ? '2580' : String(randomInt(0, 10000)).padStart(4, '0')
  const outcome = await db.transaction(async (trx) => {
    if (phone || email) {
      await trx
        .table('customer_otp_challenges')
        .insert({
          id: randomUUID(),
          channel,
          phone_e164: phone ?? null,
          email: email ?? null,
          attempt_count: 0,
          send_count: 0,
          send_window_at: new Date(),
          expires_at: new Date(),
          // MySQL TIMESTAMP(0) may round current milliseconds into the next second.
          resend_available_at: new Date(Date.now() - 2000),
          created_at: new Date(),
        })
        .onConflict(email ? 'email' : 'phone_e164')
        .ignore()
    }
    const row = await trx
      .from('customer_otp_challenges')
      .where(phone ? 'phone_e164' : email ? 'email' : 'id', phone ?? email ?? challengeId!)
      .forUpdate()
      .first()
    if (!row) throw new ApiError(422, 'INVALID_CHALLENGE', 'Request a new verification code')
    if (
      !phone &&
      !email &&
      (row.purpose !== purpose ||
        (identity &&
          (row.customer_id !== identity.customer.id || row.session_id !== identity.session_id)))
    ) {
      throw new ApiError(422, 'INVALID_CHALLENGE', 'Request a new verification code')
    }
    const { column, verified } = IDENTIFIER[channel]
    const value = row[column] as string
    if (identity) {
      const current = identity.customer[column as 'phone_e164' | 'email']
      if (current === value && identity.customer[verified])
        throw channel === 'email'
          ? new ApiError(422, 'EMAIL_UNCHANGED', 'This email is already verified')
          : new ApiError(422, 'PHONE_UNCHANGED', 'Enter a different phone number')
      // Only a verified holder blocks; an unverified one gives way to whoever proves it.
      const taken = await trx
        .from('customers')
        .where(column, value)
        .whereNot('id', identity.customer.id)
        .whereNotNull(verified)
        .first()
      if (taken)
        throw channel === 'email'
          ? new ApiError(409, 'EMAIL_IN_USE', 'This email is already registered')
          : new ApiError(409, 'PHONE_IN_USE', 'This phone number is already registered')
    } else {
      // Do not send a code to a deactivated account.
      const owner = await trx.from('customers').where(column, value).select('active').first()
      if (owner && !owner.active)
        throw new ApiError(403, 'ACCOUNT_DISABLED', 'This account has been deactivated')
    }
    const inWindow = Date.now() - new Date(row.send_window_at).getTime() < sendWindowMs
    if (!expired(row.resend_available_at) || (inWindow && row.send_count >= sendLimit)) {
      throw new ApiError(
        429,
        'OTP_RATE_LIMITED',
        'Wait before requesting another verification code'
      )
    }
    if (!viaTwilio)
      while (!fixedOtp && row.code_hash === codeHash(row.id, code))
        code = String(randomInt(0, 10000)).padStart(4, '0')
    const fields = {
      code_hash: viaTwilio ? TWILIO_CODE : codeHash(row.id, code),
      attempt_count: 0,
      send_count: inWindow ? Number(row.send_count) + 1 : 1,
      send_window_at: inWindow ? row.send_window_at : new Date(),
      expires_at: future(300),
      resend_available_at: fixedOtp ? new Date(Date.now() - 2000) : future(60),
      verified_at: null,
      consumed_at: null,
      verification_token_hash: null,
      verification_expires_at: null,
      purpose,
      customer_id: identity?.customer.id ?? null,
      session_id: identity?.session_id ?? null,
    }
    await trx.from('customer_otp_challenges').where('id', row.id).update(fields)
    return { ...row, ...fields }
  })
  try {
    if (outcome.channel === 'email') await sendOtpEmail(outcome.email, code)
    else await sendSms(outcome.phone_e164, code)
  } catch (error) {
    await db
      .from('customer_otp_challenges')
      .where('id', outcome.id)
      .where('code_hash', outcome.code_hash)
      .update({ code_hash: null, expires_at: new Date() })
    throw error
  }
  return {
    data: {
      id: outcome.id,
      channel: outcome.channel as Channel,
      expires_at: iso(outcome.expires_at),
      resend_available_at: iso(outcome.resend_available_at),
    },
  }
}

export async function verifyOtp(id: string, code: string, identity?: CustomerIdentity) {
  let refused = false
  const result = await db.transaction(async (trx) => {
    const row = await trx.from('customer_otp_challenges').where('id', id).forUpdate().first()
    const expectedPurposes = identity ? ['phone_change', 'email_change'] : ['sign_in']
    if (
      !row ||
      !expectedPurposes.includes(row.purpose) ||
      (identity &&
        (row.customer_id !== identity.customer.id || row.session_id !== identity.session_id)) ||
      !row.code_hash ||
      expired(row.expires_at) ||
      row.verified_at ||
      row.attempt_count >= 5
    )
      return null
    const matches =
      row.code_hash === TWILIO_CODE
        ? await checkTwilioCode(row.phone_e164, code)
        : timingSafeEqual(Buffer.from(row.code_hash, 'hex'), Buffer.from(codeHash(id, code), 'hex'))
    await trx
      .from('customer_otp_challenges')
      .where('id', id)
      .update({ attempt_count: Number(row.attempt_count) + 1 })
    if (!matches) return null // Commit failed attempt before returning an error.
    const channel = row.channel as Channel
    const { column, verified } = IDENTIFIER[channel]
    let nextAction: string
    if (identity) {
      nextAction = channel === 'email' ? 'update_email' : 'update_phone'
    } else {
      const holder = await trx.from('customers').where(column, row[column]).first()
      if (holder && !holder[verified] && channel === 'phone') {
        // A proven phone beats an account that only typed it: registering moves it here.
        nextAction = 'create_account'
      } else if (holder && !holder[verified]) {
        // The code was right, but this email cannot sign in to that account yet.
        await trx
          .from('customer_otp_challenges')
          .where('id', id)
          .update({ code_hash: null, expires_at: new Date() })
        refused = true
        return null
      } else {
        nextAction = holder ? 'sign_in' : 'create_account'
      }
    }
    const verificationToken = opaque('cv')
    await trx
      .from('customer_otp_challenges')
      .where('id', id)
      .update({
        code_hash: null,
        verified_at: new Date(),
        verification_token_hash: digest(verificationToken),
        verification_expires_at: future(600),
      })
    return {
      next_action: nextAction,
      channel,
      verification_token: verificationToken,
      expires_in: 600,
    }
  })
  if (refused) throw emailLoginNotEnabled()
  if (!result) throw new ApiError(422, 'INVALID_OTP', 'Code is invalid, expired or already used')
  return { data: result }
}

async function issueSession(
  trx: TransactionClientContract,
  customerId: number,
  authenticatedAt: Date
) {
  const id = randomUUID()
  const accessToken = opaque('ca')
  const refreshToken = opaque('cr')
  const expiresAt = future(SESSION_SECONDS)
  await trx.table('customer_sessions').insert({
    id,
    customer_id: customerId,
    access_token_hash: digest(accessToken),
    access_expires_at: future(ACCESS_SECONDS),
    authenticated_at: authenticatedAt,
    expires_at: expiresAt,
    created_at: new Date(),
  })
  await trx.table('customer_refresh_tokens').insert({
    id: randomUUID(),
    session_id: id,
    token_hash: digest(refreshToken),
    expires_at: expiresAt,
    created_at: new Date(),
  })
  const row = await trx.from('customers').where('id', customerId).firstOrFail()
  return {
    data: {
      customer: customer(row),
      credentials: {
        access_token: accessToken,
        refresh_token: refreshToken,
        expires_in: ACCESS_SECONDS,
      },
    },
  }
}

type Registration = {
  first_name: string
  last_name: string
  email?: string | null
  phone_e164?: string | null
}

/** Throws when another account already holds this email (verified or not). */
async function assertEmailFree(
  trx: Pick<typeof db, 'from'>,
  email: string | null | undefined,
  exceptId?: number
) {
  if (!email) return
  const query = trx.from('customers').where('email', email.toLowerCase())
  if (exceptId) query.whereNot('id', exceptId)
  if (await query.first())
    throw new ApiError(409, 'EMAIL_IN_USE', 'This email is already registered')
}

/** Throws when another account already holds this phone (verified or not). */
async function assertPhoneFree(trx: Pick<typeof db, 'from'>, phone: string, exceptId?: number) {
  const query = trx.from('customers').where('phone_e164', phone)
  if (exceptId) query.whereNot('id', exceptId)
  if (await query.first())
    throw new ApiError(409, 'PHONE_IN_USE', 'This phone number is already registered')
}

/**
 * Signs in or creates the account for a verified code.
 *
 * - Phone code: the phone is verified; an optional email is saved unverified.
 * - Email code: the email is verified; a phone number is required and saved unverified.
 */
export async function exchangeVerification(token: string, registration?: Registration) {
  let welcomeTo: string | null = null
  const session = await db.transaction(async (trx) => {
    const challenge = await trx
      .from('customer_otp_challenges')
      .where('verification_token_hash', digest(token))
      .forUpdate()
      .first()
    if (
      !challenge ||
      challenge.purpose !== 'sign_in' ||
      !challenge.verified_at ||
      challenge.consumed_at ||
      !challenge.verification_expires_at ||
      expired(challenge.verification_expires_at)
    ) {
      throw new ApiError(401, 'INVALID_VERIFICATION', 'Verify your phone or email again')
    }
    const channel = challenge.channel as Channel
    const { column, verified } = IDENTIFIER[channel]
    const holder = await trx.from('customers').where(column, challenge[column]).first()
    // A phone held unverified by another account is not that account's: the person who proved
    // it registers with it and the other account gives it up. An unverified email is refused.
    const takeUnverifiedPhone = Boolean(holder && !holder[verified] && channel === 'phone')
    if (holder && !holder[verified] && !takeUnverifiedPhone) throw emailLoginNotEnabled()
    let row = takeUnverifiedPhone ? undefined : holder
    if (registration && row)
      throw new ApiError(409, 'CUSTOMER_EXISTS', 'Sign in using the verified phone or email')
    if (!registration && !row)
      throw new ApiError(
        409,
        'REGISTRATION_REQUIRED',
        'Create an account using the verified phone or email'
      )
    if (row && !row.active)
      throw new ApiError(403, 'ACCOUNT_DISABLED', 'This account has been deactivated')
    if (registration) {
      let values: Record<string, unknown>
      if (channel === 'email') {
        if (!registration.phone_e164)
          throw new ApiError(422, 'VALIDATION_ERROR', 'Enter your mobile number', {
            phone_e164: ['Enter your mobile number'],
          })
        await assertPhoneFree(trx, registration.phone_e164)
        values = {
          email: challenge.email,
          email_verified_at: challenge.verified_at,
          phone_e164: registration.phone_e164,
          phone_verified_at: null,
        }
      } else {
        await assertEmailFree(trx, registration.email)
        if (takeUnverifiedPhone) await claimIdentifier(trx, 'phone', challenge.phone_e164, 0)
        values = {
          phone_e164: challenge.phone_e164,
          phone_verified_at: challenge.verified_at,
          email: registration.email?.toLowerCase() ?? null,
          email_verified_at: null,
        }
      }
      const [id] = await trx.table('customers').insert({
        first_name: registration.first_name,
        last_name: registration.last_name,
        created_at: new Date(),
        ...values,
      })
      row = { id }
      welcomeTo = (values.email as string | null) ?? null
    }
    await trx
      .from('customer_otp_challenges')
      .where('id', challenge.id)
      .update({ consumed_at: new Date(), verification_token_hash: null })
    return issueSession(trx, Number(row!.id), new Date(challenge.verified_at))
  })
  // Sent after the account is saved, in the background so a slow mail server never delays sign-up.
  if (registration && welcomeTo) void sendCustomerWelcomeEmail(welcomeTo, registration.first_name)
  return session
}

export async function authenticateCustomer(token: string) {
  if (!/^ca_[A-Za-z0-9_-]{64}$/.test(token))
    throw new ApiError(401, 'UNAUTHENTICATED', 'Customer authentication required')
  const row = await db
    .from('customer_sessions as s')
    .join('customers as c', 'c.id', 's.customer_id')
    .where('s.access_token_hash', digest(token))
    .whereNull('s.revoked_at')
    .where('s.access_expires_at', '>', new Date())
    .where('s.expires_at', '>', new Date())
    .select('c.*', 's.id as session_id', 's.authenticated_at')
    .first()
  if (!row) throw new ApiError(401, 'UNAUTHENTICATED', 'Customer authentication required')
  if (!row.active) throw new ApiError(403, 'ACCOUNT_DISABLED', 'This account has been deactivated')
  return {
    customer: customer(row),
    session_id: String(row.session_id),
    authenticated_at: iso(row.authenticated_at)!,
  }
}

export type CustomerIdentity = Awaited<ReturnType<typeof authenticateCustomer>>

export async function refreshCustomer(token: string) {
  const outcome = await db.transaction(async (trx) => {
    const old = await trx
      .from('customer_refresh_tokens as r')
      .join('customer_sessions as s', 's.id', 'r.session_id')
      .where('r.token_hash', digest(token))
      .select(
        'r.id',
        'r.consumed_at',
        's.id as session_id',
        's.customer_id',
        's.expires_at',
        's.revoked_at'
      )
      .forUpdate()
      .first()
    if (!old || old.revoked_at || expired(old.expires_at)) return null
    const owner = await trx.from('customers').where('id', old.customer_id).select('active').first()
    if (!owner?.active) return null
    if (old.consumed_at) {
      await trx
        .from('customer_sessions')
        .where('id', old.session_id)
        .update({ revoked_at: new Date() })
      return null
    }
    const accessToken = opaque('ca')
    const refreshToken = opaque('cr')
    await trx
      .from('customer_refresh_tokens')
      .where('id', old.id)
      .update({ consumed_at: new Date() })
    await trx.table('customer_refresh_tokens').insert({
      id: randomUUID(),
      session_id: old.session_id,
      token_hash: digest(refreshToken),
      expires_at: old.expires_at,
      created_at: new Date(),
    })
    await trx
      .from('customer_sessions')
      .where('id', old.session_id)
      .update({
        access_token_hash: digest(accessToken),
        access_expires_at: future(ACCESS_SECONDS),
      })
    const row = await trx.from('customers').where('id', old.customer_id).firstOrFail()
    return {
      data: {
        customer: customer(row),
        credentials: {
          access_token: accessToken,
          refresh_token: refreshToken,
          expires_in: ACCESS_SECONDS,
        },
      },
    }
  })
  if (!outcome) throw new ApiError(401, 'INVALID_REFRESH_TOKEN', 'Session expired')
  return outcome
}

export async function logoutCustomer(identity: CustomerIdentity) {
  await db
    .from('customer_sessions')
    .where('id', identity.session_id)
    .update({ revoked_at: new Date() })
}

/** Videos and comments whose counters include this customer's activity, locked for update. */
async function lockVideoActivity(trx: TransactionClientContract, customerId: number) {
  const videos = await trx.rawQuery(
    `SELECT video_id AS id FROM video_comments WHERE customer_id = ?
     UNION SELECT video_id FROM video_likes WHERE customer_id = ?
     UNION SELECT video_id FROM video_saves WHERE customer_id = ?`,
    [customerId, customerId, customerId]
  )
  // Likes on the customer's own comments vanish with those comments; only others need a recount.
  const comments = await trx
    .from('video_comment_likes as l')
    .join('video_comments as c', 'c.id', 'l.comment_id')
    .where('l.customer_id', customerId)
    .whereNot('c.customer_id', customerId)
    .select('l.comment_id as id')
  const videoIds = (videos[0] as { id: number }[]).map((item) => Number(item.id))
  const commentIds = (comments as { id: number }[]).map((item) => Number(item.id))
  if (videoIds.length) await trx.from('videos').whereIn('id', videoIds).forUpdate().select('id')
  if (commentIds.length)
    await trx.from('video_comments').whereIn('id', commentIds).forUpdate().select('id')
  return { videoIds, commentIds }
}

export async function deleteCustomer(identity: CustomerIdentity) {
  if (Date.now() - new Date(identity.authenticated_at).getTime() > 600000) {
    throw new ApiError(
      403,
      'REAUTHENTICATION_REQUIRED',
      'Sign in again before deleting your account'
    )
  }
  const photoId = await db.transaction(async (trx) => {
    const row = await trx.from('customers').where('id', identity.customer.id).forUpdate().first()
    if (!row) throw new ApiError(401, 'UNAUTHENTICATED', 'Customer authentication required')
    await trx.from('contact_requests').where('customer_id', row.id).delete()
    await trx
      .from('customer_otp_challenges')
      .where((query) => {
        query.where('customer_id', row.id)
        if (row.phone_e164) query.orWhere('phone_e164', row.phone_e164)
        if (row.email) query.orWhere('email', row.email)
      })
      .delete()
    // The cascade below also removes this customer's video comments, likes and saves, which
    // would leave stale counters. Lock what they touched, delete, then recount those rows.
    const { videoIds, commentIds } = await lockVideoActivity(trx, Number(row.id))
    await trx.from('customers').where('id', row.id).delete()
    // FK cascades erase sessions, refresh digests and legal snapshots in the same transaction.
    await recountVideos(trx, videoIds)
    await recountComments(trx, commentIds)
    return row.profile_photo_id as string | null
  })
  await eraseProfilePhoto(photoId)
}

type ProfileInput = {
  first_name?: string
  last_name?: string
  email?: string | null
  email_verification_token?: string
  phone_e164?: string
  phone_verification_token?: string
}

/** A verified, unused profile code for this session, or an error. */
async function profileProof(
  trx: TransactionClientContract,
  identity: CustomerIdentity,
  token: string | undefined,
  purpose: 'phone_change' | 'email_change'
) {
  if (!token) return null
  const proof = await trx
    .from('customer_otp_challenges')
    .where('verification_token_hash', digest(token))
    .forUpdate()
    .first()
  if (
    !proof ||
    proof.purpose !== purpose ||
    proof.customer_id !== identity.customer.id ||
    proof.session_id !== identity.session_id ||
    !proof.verified_at ||
    proof.consumed_at ||
    !proof.verification_expires_at ||
    expired(proof.verification_expires_at)
  ) {
    throw new ApiError(
      401,
      'INVALID_VERIFICATION',
      purpose === 'email_change' ? 'Verify your email again' : 'Verify your new phone again'
    )
  }
  return proof as Row
}

/**
 * Moves a proven phone/email to this account. Another account that holds it unverified loses
 * it (it never proved it); a verified holder keeps it and the change is refused.
 */
async function claimIdentifier(
  trx: TransactionClientContract,
  channel: Channel,
  value: string,
  customerId: number
) {
  const { column, verified } = IDENTIFIER[channel]
  const holder = await trx
    .from('customers')
    .where(column, value)
    .whereNot('id', customerId)
    .forUpdate()
    .first()
  if (!holder) return
  if (holder[verified])
    throw channel === 'email'
      ? new ApiError(409, 'EMAIL_IN_USE', 'This email is already registered')
      : new ApiError(409, 'PHONE_IN_USE', 'This phone number is already registered')
  await trx
    .from('customers')
    .where('id', holder.id)
    .update({ [column]: null, [verified]: null, updated_at: new Date() })
}

export async function updateCustomerProfile(identity: CustomerIdentity, input: ProfileInput) {
  if (!Object.values(input).some((value) => value !== undefined)) {
    throw new ApiError(422, 'EMPTY_UPDATE', 'Provide at least one profile field')
  }
  return db.transaction(async (trx) => {
    const phoneProof = await profileProof(
      trx,
      identity,
      input.phone_verification_token,
      'phone_change'
    )
    const emailProof = await profileProof(
      trx,
      identity,
      input.email_verification_token,
      'email_change'
    )
    const row = await trx.from('customers').where('id', identity.customer.id).forUpdate().first()
    if (!row) throw new ApiError(401, 'UNAUTHENTICATED', 'Customer authentication required')
    const session = await trx
      .from('customer_sessions')
      .where('id', identity.session_id)
      .whereNull('revoked_at')
      .where('expires_at', '>', new Date())
      .first()
    if (!session) throw new ApiError(401, 'UNAUTHENTICATED', 'Customer authentication required')
    const fields: Record<string, unknown> = { updated_at: new Date() }
    if (input.first_name !== undefined) fields.first_name = input.first_name
    if (input.last_name !== undefined) fields.last_name = input.last_name

    // Email: a verified email is a way to sign in, so changing it needs a code unless the
    // account can still sign in with a verified phone.
    const newEmail = input.email === undefined ? undefined : (input.email?.toLowerCase() ?? null)
    if (emailProof) {
      if (newEmail !== emailProof.email)
        throw new ApiError(422, 'EMAIL_MISMATCH', 'Save the email you verified')
      await claimIdentifier(trx, 'email', emailProof.email, row.id)
      fields.email = emailProof.email
      fields.email_verified_at = emailProof.verified_at
    } else if (newEmail !== undefined && newEmail !== row.email) {
      if (!row.phone_verified_at)
        throw new ApiError(
          422,
          newEmail ? 'EMAIL_VERIFICATION_REQUIRED' : 'EMAIL_REQUIRED',
          newEmail
            ? 'Verify your new email before saving it'
            : 'You sign in with this email, so it cannot be removed'
        )
      await assertEmailFree(trx, newEmail, row.id)
      fields.email = newEmail
      fields.email_verified_at = null
    }

    // Phone: always needs a code to change; the same code also verifies an unverified phone.
    if (input.phone_e164 && input.phone_e164 !== row.phone_e164 && !phoneProof) {
      throw new ApiError(
        422,
        'PHONE_VERIFICATION_REQUIRED',
        'Verify your new phone before saving it'
      )
    }
    if (phoneProof) {
      if (!input.phone_e164 || input.phone_e164 !== phoneProof.phone_e164) {
        throw new ApiError(422, 'PHONE_MISMATCH', 'Save the phone number you verified')
      }
      await claimIdentifier(trx, 'phone', phoneProof.phone_e164, row.id)
      fields.phone_e164 = phoneProof.phone_e164
      fields.phone_verified_at = phoneProof.verified_at
    }

    for (const proof of [phoneProof, emailProof].filter(Boolean) as Row[]) {
      await trx
        .from('customer_otp_challenges')
        .where('id', proof.id)
        .update({ consumed_at: new Date(), verification_token_hash: null })
    }
    const latestProof = [phoneProof, emailProof]
      .filter(Boolean)
      .map((proof) => new Date(proof!.verified_at))
      .sort((a, b) => b.getTime() - a.getTime())[0]
    if (latestProof) {
      // A new sign-in identifier ends every other session.
      await trx
        .from('customer_sessions')
        .where('customer_id', row.id)
        .whereNot('id', identity.session_id)
        .update({ revoked_at: new Date() })
      await trx
        .from('customer_sessions')
        .where('id', identity.session_id)
        .update({ authenticated_at: latestProof })
    }
    await trx.from('customers').where('id', row.id).update(fields)
    const updated = await trx.from('customers').where('id', row.id).firstOrFail()
    return { data: customer(updated) }
  })
}

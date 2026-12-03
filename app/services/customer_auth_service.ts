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
import { recountComments, recountVideos } from './video_counter_service.js'

const digest = (token: string) => createHash('sha256').update(token).digest('hex')
const opaque = (prefix: string) => `${prefix}_${randomBytes(48).toString('base64url')}`
const codeHash = (id: string, code: string) =>
  createHmac('sha256', otpSecret()).update(`${id}:${code}`).digest('hex')
const future = (seconds: number) => new Date(Date.now() + seconds * 1000)
const expired = (value: string | Date) => new Date(value).getTime() <= Date.now()
const ACCESS_SECONDS = 900
const SESSION_SECONDS = 7 * 86400

export async function requestOtp(
  phone?: string,
  challengeId?: string,
  identity?: CustomerIdentity
) {
  assertSmsConfigured()
  if (identity && Date.now() - new Date(identity.authenticated_at).getTime() > 600000) {
    throw new ApiError(
      403,
      'REAUTHENTICATION_REQUIRED',
      'Verify your current phone again before changing it'
    )
  }
  const fixedOtp = fixedOtpEnabled()
  // With Twilio Verify, Twilio makes, sends and checks the code; we keep the challenge and limits.
  const viaTwilio = otpProvider() === 'twilio'
  const sendWindowMs = fixedOtp ? 60000 : 3600000
  const sendLimit = fixedOtp ? 10 : 5
  let code = fixedOtp ? '2580' : String(randomInt(0, 10000)).padStart(4, '0')
  const outcome = await db.transaction(async (trx) => {
    if (phone) {
      await trx
        .table('customer_otp_challenges')
        .insert({
          id: randomUUID(),
          phone_e164: phone,
          attempt_count: 0,
          send_count: 0,
          send_window_at: new Date(),
          expires_at: new Date(),
          // MySQL TIMESTAMP(0) may round current milliseconds into the next second.
          resend_available_at: new Date(Date.now() - 2000),
          created_at: new Date(),
        })
        .onConflict('phone_e164')
        .ignore()
    }
    const row = await trx
      .from('customer_otp_challenges')
      .where(phone ? 'phone_e164' : 'id', phone ?? challengeId!)
      .forUpdate()
      .first()
    if (!row) throw new ApiError(422, 'INVALID_CHALLENGE', 'Request a new verification code')
    if (
      !phone &&
      (row.purpose !== (identity ? 'phone_change' : 'sign_in') ||
        (identity &&
          (row.customer_id !== identity.customer.id || row.session_id !== identity.session_id)))
    ) {
      throw new ApiError(422, 'INVALID_CHALLENGE', 'Request a new verification code')
    }
    if (identity) {
      if (row.phone_e164 === identity.customer.phone_e164)
        throw new ApiError(422, 'PHONE_UNCHANGED', 'Enter a different phone number')
      const taken = await trx.from('customers').where('phone_e164', row.phone_e164).first()
      if (taken) throw new ApiError(409, 'PHONE_IN_USE', 'This phone number is already registered')
    }
    if (!identity) {
      // Do not send an SMS to a deactivated account.
      const owner = await trx
        .from('customers')
        .where('phone_e164', row.phone_e164)
        .select('active')
        .first()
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
      purpose: identity ? 'phone_change' : 'sign_in',
      customer_id: identity?.customer.id ?? null,
      session_id: identity?.session_id ?? null,
    }
    await trx.from('customer_otp_challenges').where('id', row.id).update(fields)
    return { ...row, ...fields }
  })
  try {
    await sendSms(outcome.phone_e164, code)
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
      expires_at: iso(outcome.expires_at),
      resend_available_at: iso(outcome.resend_available_at),
    },
  }
}

export async function verifyOtp(id: string, code: string, identity?: CustomerIdentity) {
  const result = await db.transaction(async (trx) => {
    const row = await trx.from('customer_otp_challenges').where('id', id).forUpdate().first()
    if (
      !row ||
      row.purpose !== (identity ? 'phone_change' : 'sign_in') ||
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
    const existing = await trx.from('customers').where('phone_e164', row.phone_e164).first()
    return {
      next_action: identity ? 'update_phone' : existing ? 'sign_in' : 'create_account',
      verification_token: verificationToken,
      expires_in: 600,
    }
  })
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
}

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

export async function exchangeVerification(token: string, registration?: Registration) {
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
      throw new ApiError(401, 'INVALID_VERIFICATION', 'Verify your phone again')
    }
    let row = await trx.from('customers').where('phone_e164', challenge.phone_e164).first()
    if (registration && row)
      throw new ApiError(409, 'CUSTOMER_EXISTS', 'Sign in using the verified phone')
    if (!registration && !row)
      throw new ApiError(409, 'REGISTRATION_REQUIRED', 'Create an account using the verified phone')
    if (row && !row.active)
      throw new ApiError(403, 'ACCOUNT_DISABLED', 'This account has been deactivated')
    if (registration) {
      await assertEmailFree(trx, registration.email)
      const [id] = await trx.table('customers').insert({
        phone_e164: challenge.phone_e164,
        first_name: registration.first_name,
        last_name: registration.last_name,
        email: registration.email?.toLowerCase() ?? null,
        phone_verified_at: challenge.verified_at,
        created_at: new Date(),
      })
      row = { id }
    }
    await trx
      .from('customer_otp_challenges')
      .where('id', challenge.id)
      .update({ consumed_at: new Date(), verification_token_hash: null })
    return issueSession(trx, Number(row!.id), new Date(challenge.verified_at))
  })
  // Sent after the account is saved, in the background so a slow mail server never delays sign-up.
  if (registration?.email)
    void sendCustomerWelcomeEmail(registration.email.toLowerCase(), registration.first_name)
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
      'Verify your phone again before deleting your account'
    )
  }
  const photoId = await db.transaction(async (trx) => {
    const row = await trx.from('customers').where('id', identity.customer.id).forUpdate().first()
    if (!row) throw new ApiError(401, 'UNAUTHENTICATED', 'Customer authentication required')
    await trx.from('contact_requests').where('customer_id', row.id).delete()
    await trx.from('customer_otp_challenges').where('phone_e164', row.phone_e164).delete()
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
  phone_e164?: string
  phone_verification_token?: string
}

export async function updateCustomerProfile(identity: CustomerIdentity, input: ProfileInput) {
  if (!Object.values(input).some((value) => value !== undefined)) {
    throw new ApiError(422, 'EMPTY_UPDATE', 'Provide at least one profile field')
  }
  return db.transaction(async (trx) => {
    const proof = input.phone_verification_token
      ? await trx
          .from('customer_otp_challenges')
          .where('verification_token_hash', digest(input.phone_verification_token))
          .forUpdate()
          .first()
      : null
    if (
      input.phone_verification_token &&
      (!proof ||
        proof.purpose !== 'phone_change' ||
        proof.customer_id !== identity.customer.id ||
        proof.session_id !== identity.session_id ||
        !proof.verified_at ||
        proof.consumed_at ||
        !proof.verification_expires_at ||
        expired(proof.verification_expires_at))
    ) {
      throw new ApiError(401, 'INVALID_VERIFICATION', 'Verify your new phone again')
    }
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
    if (input.email !== undefined) {
      await assertEmailFree(trx, input.email, row.id)
      fields.email = input.email?.toLowerCase() ?? null
    }
    if (input.phone_e164 && input.phone_e164 !== row.phone_e164 && !proof) {
      throw new ApiError(
        422,
        'PHONE_VERIFICATION_REQUIRED',
        'Verify your new phone before saving it'
      )
    }
    if (proof) {
      if (!input.phone_e164 || input.phone_e164 !== proof.phone_e164) {
        throw new ApiError(422, 'PHONE_MISMATCH', 'Save the phone number you verified')
      }
      const taken = await trx
        .from('customers')
        .where('phone_e164', proof.phone_e164)
        .whereNot('id', row.id)
        .first()
      if (taken) throw new ApiError(409, 'PHONE_IN_USE', 'This phone number is already registered')
      fields.phone_e164 = proof.phone_e164
      fields.phone_verified_at = proof.verified_at
      await trx
        .from('customer_otp_challenges')
        .where('id', proof.id)
        .update({ consumed_at: new Date(), verification_token_hash: null })
      await trx
        .from('customer_sessions')
        .where('customer_id', row.id)
        .whereNot('id', identity.session_id)
        .update({ revoked_at: new Date() })
      await trx
        .from('customer_sessions')
        .where('id', identity.session_id)
        .update({ authenticated_at: proof.verified_at })
    }
    await trx.from('customers').where('id', row.id).update(fields)
    const updated = await trx.from('customers').where('id', row.id).firstOrFail()
    return { data: customer(updated) }
  })
}

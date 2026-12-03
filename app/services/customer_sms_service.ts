import app from '@adonisjs/core/services/app'
import logger from '@adonisjs/core/services/logger'
import env from '#start/env'
import { ApiError } from './api_error.js'

type Sender = (phone: string, code: string) => Promise<void>
let testSender: Sender | undefined

/** Stored in `code_hash` when Twilio Verify holds the code; Twilio checks it, not us. */
export const TWILIO_CODE = 'twilio-verify'

export function fixedOtpEnabled() {
  return env.get('NODE_ENV') !== 'test' && env.get('CUSTOMER_OTP_DEV_RESPONSE') === true
}

/** Test injection is deliberately unavailable outside NODE_ENV=test. */
export function setTestSmsSender(sender?: Sender) {
  if (!app.inTest) throw new Error('SMS test sender is only available in tests')
  testSender = sender
}

function twilio() {
  const accountSid = env.get('TWILIO_ACCOUNT_SID')
  const authToken = env.get('TWILIO_AUTH_TOKEN')?.release()
  const serviceSid = env.get('TWILIO_VERIFY_SERVICE_SID')
  return accountSid && authToken && serviceSid ? { accountSid, authToken, serviceSid } : null
}

/** Where codes come from: the fixed dev code, the test sender, or Twilio Verify. */
export function otpProvider(): 'fixed' | 'test' | 'twilio' {
  if (fixedOtpEnabled()) return 'fixed'
  if (app.inTest && testSender) return 'test'
  if (twilio()) return 'twilio'
  throw new ApiError(503, 'OTP_UNAVAILABLE', 'Phone verification is not configured')
}

/** Secret for hashing codes we generate ourselves (fixed and test modes). */
export function otpSecret(): string {
  const secret = env.get('CUSTOMER_OTP_SECRET')?.release()
  if (secret && secret.length >= 32) return secret
  if (app.inTest && testSender) return 'isolated-test-otp-secret-never-for-production'
  throw new ApiError(503, 'OTP_UNAVAILABLE', 'Phone verification is not configured')
}

export function assertSmsConfigured() {
  if (otpProvider() !== 'twilio') otpSecret()
}

const deliveryFailed = () =>
  new ApiError(503, 'OTP_DELIVERY_FAILED', 'Could not send verification code. Try again later')

async function twilioRequest(path: string, form: Record<string, string>) {
  const config = twilio()
  if (!config) throw new ApiError(503, 'OTP_UNAVAILABLE', 'Phone verification is not configured')
  const auth = Buffer.from(`${config.accountSid}:${config.authToken}`).toString('base64')
  const response = await fetch(
    `https://verify.twilio.com/v2/Services/${encodeURIComponent(config.serviceSid)}/${path}`,
    {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      headers: {
        'Authorization': `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(form),
    }
  )
  const body = (await response.json().catch(() => ({}))) as {
    status?: string
    code?: number
    message?: string
  }
  return { status: response.status, body }
}

/** Last 4 digits only, enough to match a support report. */
const maskPhone = (phone: string) => `***${phone.slice(-4)}`

/**
 * Records why Twilio refused a request so the cause shows in the server log (for example 21608:
 * unverified number on a trial account). Logs Twilio's status, error code and reason with links
 * removed; never the OTP, credentials or the full phone number.
 */
function logTwilioFailure(
  action: 'send' | 'check',
  phone: string,
  details: { status?: number; code?: number; reason?: string }
) {
  logger.warn(
    {
      twilioAction: action,
      phone: maskPhone(phone),
      httpStatus: details.status,
      twilioCode: details.code,
      twilioReason: details.reason?.replace(/https?:\/\/\S+/g, '[link]').slice(0, 300),
    },
    'Twilio Verify request failed'
  )
}

const errorReason = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error'

/** Sends the code: Twilio Verify makes and texts its own code; test mode gets ours. */
export async function sendSms(phone: string, code: string) {
  const provider = otpProvider()
  if (provider === 'fixed') return
  if (provider === 'test') {
    try {
      return await testSender!(phone, code)
    } catch {
      throw deliveryFailed()
    }
  }
  let result
  try {
    result = await twilioRequest('Verifications', { To: phone, Channel: 'sms' })
  } catch (error) {
    logTwilioFailure('send', phone, { reason: errorReason(error) })
    throw deliveryFailed()
  }
  if (result.status === 201 || result.status === 200) return
  logTwilioFailure('send', phone, {
    status: result.status,
    code: result.body.code,
    reason: result.body.message,
  })
  // 60200: invalid number; 60203 / HTTP 429: Twilio's own send limit for this number.
  if (result.body.code === 60200)
    throw new ApiError(422, 'INVALID_PHONE', 'Enter a valid mobile number', {
      phone_e164: ['Enter a valid mobile number'],
    })
  if (result.body.code === 60203 || result.status === 429)
    throw new ApiError(429, 'OTP_RATE_LIMITED', 'Wait before requesting another verification code')
  throw deliveryFailed()
}

/** Asks Twilio Verify whether the code is right. False for a wrong or expired code. */
export async function checkTwilioCode(phone: string, code: string) {
  let result
  try {
    result = await twilioRequest('VerificationCheck', { To: phone, Code: code })
  } catch (error) {
    logTwilioFailure('check', phone, { reason: errorReason(error) })
    throw deliveryFailed()
  }
  if (result.status === 200) return result.body.status === 'approved'
  // 404 / 60202 / 60023: no pending verification (expired, used, or too many attempts).
  if (result.status === 404 || result.status === 429 || result.body.code === 60202) return false
  logTwilioFailure('check', phone, {
    status: result.status,
    code: result.body.code,
    reason: result.body.message,
  })
  throw deliveryFailed()
}

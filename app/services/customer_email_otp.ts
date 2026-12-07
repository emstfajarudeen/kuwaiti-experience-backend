import logger from '@adonisjs/core/services/logger'
import env from '#start/env'
import { ApiError } from './api_error.js'
import { fixedOtpEnabled, otpSecret } from './customer_sms_service.js'
import { emailConfigured, escapeHtml, sendEmail } from './rental_provider_mailer.js'

/**
 * Sign-in and profile codes sent by email. We make and check these codes ourselves (hashed with
 * CUSTOMER_OTP_SECRET) and deliver them through Mailjet. The fixed development code mode skips
 * sending, exactly as it does for SMS.
 */
/** Whether customers may sign in or sign up with an email code (off unless turned on). */
export function emailLoginEnabled() {
  return env.get('CUSTOMER_EMAIL_LOGIN') === true
}

export function assertEmailOtpConfigured() {
  otpSecret()
  if (!fixedOtpEnabled() && !emailConfigured())
    throw new ApiError(503, 'OTP_UNAVAILABLE', 'Email verification is not configured')
}

export async function sendOtpEmail(email: string, code: string) {
  if (fixedOtpEnabled()) return
  const intro = 'Use this code to continue in The Kuwaiti Experience app:'
  const outro =
    'The code expires in 5 minutes. If you did not ask for it, ignore this email; nobody can sign in without the code.'
  try {
    await sendEmail({
      to: email,
      subject: 'Your Kuwaiti Experience verification code',
      text: `${intro}\n\n${code}\n\n${outro}\n\nThe Kuwaiti Experience`,
      html:
        `<p>${escapeHtml(intro)}</p>` +
        `<p style="font-size:28px;font-weight:bold;letter-spacing:6px">${escapeHtml(code)}</p>` +
        `<p style="color:#667">${escapeHtml(outro)}</p><p>The Kuwaiti Experience</p>`,
    })
  } catch (error) {
    // The code itself is never logged.
    logger.warn(
      { reason: error instanceof Error ? error.message.slice(0, 300) : 'unknown error' },
      'Email verification code could not be sent'
    )
    throw new ApiError(
      503,
      'OTP_DELIVERY_FAILED',
      'Could not send verification code. Try again later'
    )
  }
}

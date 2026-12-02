import { sendEmail } from './rental_provider_mailer.js'

type ResetEmail = {
  recipient: string
  resetUrl: string
}

/** CMS staff password reset, sent through Mailjet like the other emails. */
export async function sendAdminPasswordResetEmail({ recipient, resetUrl }: ResetEmail) {
  const safeUrl = resetUrl.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
  await sendEmail({
    to: recipient,
    subject: 'Reset your Content Studio password',
    text:
      'We received a request to reset your Content Studio password. Use this link within 20 minutes: ' +
      resetUrl +
      '\n\nIf you did not request this, you can ignore this email.',
    html:
      '<p>We received a request to reset your Content Studio password.</p>' +
      '<p><a href="' +
      safeUrl +
      '">Reset your password</a></p>' +
      '<p>This link expires in 20 minutes and can be used once.</p>' +
      '<p>If you did not request this, you can ignore this email.</p>',
  })
}

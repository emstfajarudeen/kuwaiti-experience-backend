import db from '@adonisjs/lucid/services/db'
import logger from '@adonisjs/core/services/logger'
import env from '#start/env'
import { parseSnapshot } from '../serializers/rental.js'
import { kwd, toFils } from './rental_money.js'

type Row = Record<string, any>

export type OutgoingEmail = {
  to: string
  subject: string
  html: string
  text: string
}

export interface RentalMailer {
  configured(): boolean
  send(email: OutgoingEmail): Promise<{ id: string | null }>
}

/** Splits `Name <email@x.com>` into its parts; a bare address has no name. */
export function parseAddress(value: string) {
  const match = value.trim().match(/^(.*?)\s*<([^>]+)>$/)
  if (!match) return { email: value.trim(), name: undefined }
  const name = match[1].trim().replace(/^"(.*)"$/, '$1')
  return { email: match[2].trim(), name: name || undefined }
}

/** Sends through the Mailjet Send API v3.1 (https://dev.mailjet.com/email/guides/send-api-v31/). */
class MailjetMailer implements RentalMailer {
  configured() {
    return Boolean(
      env.get('MAILJET_API_KEY') &&
      env.get('MAILJET_SECRET_KEY')?.release() &&
      env.get('RENTAL_EMAIL_FROM')
    )
  }

  async send(email: OutgoingEmail) {
    const key = env.get('MAILJET_API_KEY')
    const secret = env.get('MAILJET_SECRET_KEY')?.release()
    const from = env.get('RENTAL_EMAIL_FROM')
    if (!key || !secret || !from) throw new Error('Email delivery is not configured')
    const replyTo = env.get('RENTAL_EMAIL_REPLY_TO')
    const sender = parseAddress(from)
    const response = await fetch('https://api.mailjet.com/v3.1/send', {
      method: 'POST',
      headers: {
        'Authorization': `Basic ${Buffer.from(`${key}:${secret}`).toString('base64')}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        Messages: [
          {
            From: { Email: sender.email, ...(sender.name ? { Name: sender.name } : {}) },
            To: [{ Email: email.to }],
            Subject: email.subject,
            TextPart: email.text,
            HTMLPart: email.html,
            ...(replyTo ? { ReplyTo: { Email: parseAddress(replyTo).email } } : {}),
          },
        ],
      }),
      signal: AbortSignal.timeout(10_000),
    })
    type MailjetBody = {
      ErrorMessage?: string
      Messages?: Array<{
        Status?: string
        To?: Array<{ MessageID?: number | string; MessageUUID?: string }>
        Errors?: Array<{ ErrorMessage?: string }>
      }>
    }
    const body = (await response.json().catch(() => ({}))) as MailjetBody
    const message = body.Messages?.[0]
    if (!response.ok || message?.Status !== 'success') {
      const reason =
        message?.Errors?.map((error) => error.ErrorMessage)
          .filter(Boolean)
          .join('; ') ||
        body.ErrorMessage ||
        'unknown error'
      throw new Error(`Mailjet responded ${response.status}: ${reason}`)
    }
    const id = message.To?.[0]?.MessageID
    return { id: id === undefined ? null : String(id) }
  }
}

const NOT_CONFIGURED =
  'Email delivery is not configured (MAILJET_API_KEY, MAILJET_SECRET_KEY, RENTAL_EMAIL_FROM).'

let mailer: RentalMailer = new MailjetMailer()

/** Replaces the mailer (tests only). Returns a function that restores the previous one. */
export function swapRentalMailer(replacement: RentalMailer) {
  const previous = mailer
  mailer = replacement
  return () => {
    mailer = previous
  }
}

/** Whether Mailjet is set up (keys and sender). */
export function emailConfigured() {
  return mailer.configured()
}

/** Sends one email through the configured mailer; throws when email is not configured. */
export async function sendEmail(email: OutgoingEmail) {
  if (!mailer.configured()) throw new Error(NOT_CONFIGURED)
  return mailer.send(email)
}

export type ProviderEmailKind = 'confirmed' | 'cancelled'

const escapeHtml = (value: unknown) =>
  String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')

const kuwaitTime = (value: unknown) =>
  new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Kuwait',
  }).format(new Date(value as string))

const mapLink = (latitude: number, longitude: number) =>
  `https://www.google.com/maps/search/?api=1&query=${latitude},${longitude}`

function compose(kind: ProviderEmailKind, booking: Row, customer: Row | undefined) {
  const snapshot = parseSnapshot(booking.snapshot)
  const customerName =
    [customer?.first_name, customer?.last_name].filter(Boolean).join(' ') || 'Customer'
  const rows: Array<[string, string]> = [
    ['Reference', booking.reference],
    ['Vehicle', `${snapshot.vehicle.name_en} (${snapshot.vehicle.make} ${snapshot.vehicle.model})`],
    ['Customer', customerName],
    [
      'Customer phone',
      customer?.phone_e164
        ? `${customer.phone_e164}${customer.phone_verified_at ? '' : ' (not verified)'}`
        : '—',
    ],
    ...(snapshot.pickup_address
      ? ([
          [
            'Pick up the customer at',
            `${kuwaitTime(booking.pickup_at)} — ${snapshot.pickup_address.address}${snapshot.pickup_address.area ? ` (${snapshot.pickup_address.area.name_en})` : ''}`,
          ],
          ['Map', mapLink(snapshot.pickup_address.latitude, snapshot.pickup_address.longitude)],
          ['Driver leaves from', snapshot.pickup_location.name_en],
        ] as Array<[string, string]>)
      : ([
          ['Pickup', `${kuwaitTime(booking.pickup_at)} — ${snapshot.pickup_location.name_en}`],
        ] as Array<[string, string]>)),
    snapshot.pickup_address
      ? [
          'Drop the customer back at',
          `${kuwaitTime(booking.return_at)} — ${snapshot.pickup_address.address} (same as pickup)`,
        ]
      : ['Return', `${kuwaitTime(booking.return_at)} — ${snapshot.return_location.name_en}`],
    ['With driver', booking.with_driver ? 'Yes' : 'No'],
    ['Days', String(booking.days)],
    ['Rental amount (collect at pickup)', `KWD ${kwd(toFils(booking.rental_amount))}`],
    ...(snapshot.vehicle.mileage_limit_km
      ? ([
          [
            'Mileage',
            `${snapshot.vehicle.mileage_limit_km} km/day${snapshot.vehicle.extra_km_rate ? `, extra km KWD ${snapshot.vehicle.extra_km_rate}` : ''}`,
          ],
        ] as Array<[string, string]>)
      : []),
    ...((snapshot.vehicle.rental_terms ?? []).length
      ? ([
          [
            'Rental terms',
            (snapshot.vehicle.rental_terms ?? []).map((term) => term.label_en).join(' · '),
          ],
        ] as Array<[string, string]>)
      : []),
    ...(booking.notes
      ? ([['Customer notes', String(booking.notes)]] as Array<[string, string]>)
      : []),
    ...(kind === 'cancelled' && booking.cancel_reason
      ? ([['Cancellation reason', String(booking.cancel_reason)]] as Array<[string, string]>)
      : []),
  ]
  const subject =
    kind === 'confirmed'
      ? `New rental booking ${booking.reference}`
      : `Rental booking cancelled ${booking.reference}`
  const intro =
    kind === 'confirmed'
      ? `A customer booked your vehicle through Kuwaiti Experience. The booking fee is paid in the app; please collect the rental amount at pickup and check the customer's driving licence and ID.`
      : `This booking was cancelled. Please release the vehicle for these dates.`
  const html =
    `<p>Hello ${escapeHtml(snapshot.provider.name_en)},</p><p>${escapeHtml(intro)}</p>` +
    '<table cellpadding="6" style="border-collapse:collapse">' +
    rows
      .map(
        ([label, value]) =>
          `<tr><td style="color:#555">${escapeHtml(label)}</td><td><strong>${escapeHtml(value)}</strong></td></tr>`
      )
      .join('') +
    '</table><p>Kuwaiti Experience</p>'
  const text =
    `Hello ${snapshot.provider.name_en},\n\n${intro}\n\n` +
    rows.map(([label, value]) => `${label}: ${value}`).join('\n') +
    '\n\nKuwaiti Experience'
  return { subject, html, text }
}

/**
 * Where a booking's provider emails go: the provider's current email, else the email saved on
 * the booking when it was made. Null when neither exists.
 */
export async function providerEmailRecipient(booking: Row): Promise<string | null> {
  const provider = await db
    .from('rental_providers')
    .where('id', booking.provider_id)
    .select('email')
    .first()
  return provider?.email || parseSnapshot(booking.snapshot).provider.email || null
}

/**
 * Emails the rental provider about a booking and records the attempt. Never throws: delivery
 * problems are logged and shown on the CMS booking page, where staff can send it again.
 */
export async function sendProviderEmail(
  bookingId: number,
  kind: ProviderEmailKind,
  actorId: number | null = null
) {
  const record = async (status: 'sent' | 'failed' | 'skipped', values: Row = {}) => {
    await db.table('rental_provider_emails').insert({
      booking_id: bookingId,
      kind,
      status,
      sent_by: actorId,
      created_at: new Date(),
      ...values,
    })
    return { status, ...values } as { status: 'sent' | 'failed' | 'skipped'; error?: string }
  }
  try {
    const booking = await db.from('rental_bookings').where('id', bookingId).first()
    if (!booking) return { status: 'skipped' as const, error: 'Booking not found' }
    const recipient = await providerEmailRecipient(booking)
    if (!recipient) return await record('skipped', { error: 'The provider has no email address.' })
    if (!mailer.configured())
      return await record('skipped', {
        recipient,
        error: NOT_CONFIGURED,
      })
    const customer = await db
      .from('customers')
      .where('id', booking.customer_id)
      .select('first_name', 'last_name', 'phone_e164', 'phone_verified_at')
      .first()
    const content = compose(kind, booking, customer)
    try {
      const result = await mailer.send({ to: recipient, ...content })
      return await record('sent', { recipient, message_id: result.id })
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 500)
      logger.warn({ err: error, bookingId, kind }, 'Rental provider email failed')
      return await record('failed', { recipient, error: message })
    }
  } catch (error) {
    logger.error({ err: error, bookingId, kind }, 'Rental provider email could not be recorded')
    return { status: 'failed' as const, error: 'Unexpected error' }
  }
}

/** Provider portal account emails: the first-time invite and a password reset. */
export async function sendProviderPortalEmail(
  kind: 'invite' | 'reset',
  { recipient, url, name }: { recipient: string; url: string; name?: string }
) {
  if (!mailer.configured()) throw new Error(NOT_CONFIGURED)
  const greeting = name ? `Hello ${name},` : 'Hello,'
  const invite = kind === 'invite'
  const subject = invite
    ? 'Your Kuwaiti Experience provider portal login'
    : 'Reset your provider portal password'
  const intro = invite
    ? 'A login was created for you on the Kuwaiti Experience provider portal, where you manage your rental cars, branches, working hours and bookings.'
    : 'We received a request to reset your provider portal password.'
  const action = invite ? 'Set your password' : 'Reset your password'
  const expiry = invite
    ? 'This link expires in 72 hours and can be used once.'
    : 'This link expires in 20 minutes and can be used once. If you did not ask for this, ignore this email.'
  await mailer.send({
    to: recipient,
    subject,
    text: `${greeting}\n\n${intro}\n\n${action}: ${url}\n\n${expiry}`,
    html:
      `<p>${escapeHtml(greeting)}</p><p>${escapeHtml(intro)}</p>` +
      `<p><a href="${escapeHtml(url)}" style="display:inline-block;padding:10px 18px;background:#0f2a44;color:#fff;border-radius:6px;text-decoration:none">${action}</a></p>` +
      `<p style="color:#667">${escapeHtml(expiry)}</p>`,
  })
}

/**
 * Welcome email for a new customer who gave an email address at sign-up. Never throws:
 * registration must succeed whether or not the email goes out.
 */
export async function sendCustomerWelcomeEmail(recipient: string, firstName: string) {
  if (!mailer.configured()) return
  const greeting = `Hello ${firstName},`
  const intro =
    'Welcome to The Kuwaiti Experience! Your account is ready. Explore places, events and videos across Kuwait, and book rental cars right from the app.'
  const outro = 'If you did not create this account, you can ignore this email.'
  try {
    await mailer.send({
      to: recipient,
      subject: 'Welcome to The Kuwaiti Experience',
      text: `${greeting}\n\n${intro}\n\n${outro}\n\nThe Kuwaiti Experience`,
      html:
        `<p>${escapeHtml(greeting)}</p><p>${escapeHtml(intro)}</p>` +
        `<p style="color:#667">${escapeHtml(outro)}</p><p>The Kuwaiti Experience</p>`,
    })
  } catch (error) {
    logger.warn({ err: error }, 'Customer welcome email failed')
  }
}

export { NOT_CONFIGURED as EMAIL_NOT_CONFIGURED, escapeHtml, kuwaitTime }

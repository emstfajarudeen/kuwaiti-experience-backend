import db from '@adonisjs/lucid/services/db'
import logger from '@adonisjs/core/services/logger'
import { parseSnapshot } from '../serializers/rental.js'
import { createCustomerNotification } from './customer_notification_service.js'
import { kwd, toFils } from './rental_money.js'
import {
  EMAIL_NOT_CONFIGURED,
  emailConfigured,
  escapeHtml,
  kuwaitTime,
  sendEmail,
} from './rental_provider_mailer.js'

type Row = Record<string, any>

/** What happened to the booking, from the customer's side. */
export type CustomerBookingEvent = 'confirmed' | 'cancelled' | 'refunded'

const push: Record<
  CustomerBookingEvent,
  (reference: string) => { title: string; body: string; title_ar: string; body_ar: string }
> = {
  confirmed: (reference) => ({
    title: 'Rental booking confirmed',
    body: `Your car rental ${reference} is confirmed. Bring your driving licence and ID at pickup.`,
    title_ar: 'تم تأكيد حجز السيارة',
    body_ar: `تم تأكيد حجز السيارة ${reference}. يرجى إحضار رخصة القيادة والهوية عند الاستلام.`,
  }),
  cancelled: (reference) => ({
    title: 'Rental booking cancelled',
    body: `Your car rental ${reference} was cancelled.`,
    title_ar: 'تم إلغاء حجز السيارة',
    body_ar: `تم إلغاء حجز السيارة ${reference}.`,
  }),
  refunded: (reference) => ({
    title: 'Booking fee refunded',
    body: `We refunded the booking fee for ${reference}. It may take a few days to reach your account.`,
    title_ar: 'تم استرداد رسوم الحجز',
    body_ar: `تم استرداد رسوم الحجز ${reference}. قد يستغرق وصول المبلغ إلى حسابك بضعة أيام.`,
  }),
}

function compose(
  event: CustomerBookingEvent,
  booking: Row,
  customer: Row,
  refundedAmount: string | null
) {
  const snapshot = parseSnapshot(booking.snapshot)
  const reference = String(booking.reference)
  const pickupPlace = snapshot.pickup_address
    ? `${snapshot.pickup_address.address} (the driver picks you up)`
    : snapshot.pickup_location.name_en
  const returnPlace = snapshot.pickup_address
    ? `${snapshot.pickup_address.address} (same as pickup)`
    : snapshot.return_location.name_en
  const rows: Array<[string, string]> = [
    ['Reference', reference],
    ['Car', `${snapshot.vehicle.name_en} (${snapshot.vehicle.make} ${snapshot.vehicle.model})`],
    ['Rental company', snapshot.provider.name_en],
    ['Pickup', `${kuwaitTime(booking.pickup_at)} — ${pickupPlace}`],
    ['Return', `${kuwaitTime(booking.return_at)} — ${returnPlace}`],
    ['With driver', booking.with_driver ? 'Yes' : 'No'],
  ]
  let subject: string
  let intro: string
  let outro: string
  if (event === 'confirmed') {
    subject = `Your car rental ${reference} is confirmed`
    intro = 'Your booking fee is paid and your car rental is confirmed.'
    rows.push(['Pay at pickup', `KWD ${kwd(toFils(booking.rental_amount))}`])
    if (snapshot.provider.phone_e164)
      rows.push(['Rental company phone', snapshot.provider.phone_e164])
    outro =
      'Please bring your driving licence and ID at pickup. You can see or cancel this booking in the app.'
  } else if (event === 'cancelled') {
    subject = `Your car rental ${reference} was cancelled`
    intro =
      booking.cancelled_by === 'customer'
        ? 'You cancelled this car rental.'
        : 'Your car rental was cancelled by The Kuwaiti Experience.'
    if (booking.cancel_reason && booking.cancelled_by !== 'customer')
      rows.push(['Reason', String(booking.cancel_reason)])
    outro = 'If a refund applies, you will get a separate email when it is issued.'
  } else {
    subject = `Refund for your car rental ${reference}`
    intro = refundedAmount
      ? `We refunded your booking fee of KWD ${refundedAmount}. This booking is cancelled.`
      : 'We refunded your booking fee. This booking is cancelled.'
    outro =
      'The refund goes back to the card or account you paid with. It may take a few days to appear, depending on your bank.'
  }
  const greeting = `Hello ${customer.first_name || 'there'},`
  const html =
    `<p>${escapeHtml(greeting)}</p><p>${escapeHtml(intro)}</p>` +
    '<table cellpadding="6" style="border-collapse:collapse">' +
    rows
      .map(
        ([label, value]) =>
          `<tr><td style="color:#555">${escapeHtml(label)}</td><td><strong>${escapeHtml(value)}</strong></td></tr>`
      )
      .join('') +
    `</table><p>${escapeHtml(outro)}</p><p>The Kuwaiti Experience</p>`
  const text =
    `${greeting}\n\n${intro}\n\n` +
    rows.map(([label, value]) => `${label}: ${value}`).join('\n') +
    `\n\n${outro}\n\nThe Kuwaiti Experience`
  return { subject, html, text }
}

/** Amount of the latest refunded booking-fee payment, formatted, or null. */
async function latestRefundAmount(bookingId: number) {
  const payment = await db
    .from('rental_payments')
    .where('booking_id', bookingId)
    .where('status', 'refunded')
    .orderBy('id', 'desc')
    .first()
  return payment ? kwd(toFils(payment.amount)) : null
}

/**
 * Emails the customer about their booking and records the attempt in the booking email log.
 * Never throws. Customers without an email address are logged as "not sent".
 */
export async function sendCustomerBookingEmail(
  bookingId: number,
  event: CustomerBookingEvent,
  actorId: number | null = null
) {
  const record = async (status: 'sent' | 'failed' | 'skipped', values: Row = {}) => {
    await db.table('rental_provider_emails').insert({
      booking_id: bookingId,
      audience: 'customer',
      kind: event,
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
    const customer = await db
      .from('customers')
      .where('id', booking.customer_id)
      .select('first_name', 'email')
      .first()
    const recipient: string | null = customer?.email || null
    if (!recipient) return await record('skipped', { error: 'The customer has no email address.' })
    if (!emailConfigured())
      return await record('skipped', { recipient, error: EMAIL_NOT_CONFIGURED })
    const amount = event === 'refunded' ? await latestRefundAmount(bookingId) : null
    try {
      const result = await sendEmail({
        to: recipient,
        ...compose(event, booking, customer, amount),
      })
      return await record('sent', { recipient, message_id: result.id })
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 500)
      logger.warn({ err: error, bookingId, event }, 'Rental customer email failed')
      return await record('failed', { recipient, error: message })
    }
  } catch (error) {
    logger.error({ err: error, bookingId, event }, 'Rental customer email could not be recorded')
    return { status: 'failed' as const, error: 'Unexpected error' }
  }
}

/** Adds an in-app notification (and push) for the customer. Never throws. */
export async function pushCustomerBookingNotification(booking: Row, event: CustomerBookingEvent) {
  try {
    await createCustomerNotification(Number(booking.customer_id), {
      type: `rental_booking_${event}`,
      ...push[event](String(booking.reference)),
      action_data: {
        type: 'rental_booking',
        booking_id: Number(booking.id),
        reference: booking.reference,
      },
    })
  } catch (error) {
    logger.error(
      { err: error, bookingId: booking.id, event },
      'Rental customer notification failed'
    )
  }
}

/** Tells the customer about a booking change: app notification (push) and email. Never throws. */
export async function notifyCustomer(
  bookingId: number,
  event: CustomerBookingEvent,
  actorId: number | null = null
) {
  const booking = await db
    .from('rental_bookings')
    .where('id', bookingId)
    .first()
    .catch(() => null)
  if (booking) await pushCustomerBookingNotification(booking, event)
  await sendCustomerBookingEmail(bookingId, event, actorId)
}

/** The customer email that matches the booking's current state (for "send again"). */
export async function currentCustomerEvent(booking: Row): Promise<CustomerBookingEvent> {
  if (booking.status !== 'cancelled') return 'confirmed'
  return (await latestRefundAmount(Number(booking.id))) ? 'refunded' : 'cancelled'
}

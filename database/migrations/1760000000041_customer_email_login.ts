import { BaseSchema } from '@adonisjs/lucid/schema'

/**
 * Customers can sign in with an emailed code as well as an SMS code.
 *
 * - `customers.email_verified_at`: set once the customer proves the email with a code. Only a
 *   verified email (or phone) can be used to sign in. Existing emails start unverified.
 * - `customers.phone_e164` / `phone_verified_at` become nullable: accounts created by email have
 *   an unverified phone, and a phone held unverified moves to the customer who verifies it.
 * - `customer_otp_challenges` gets `channel` (phone or email) and a unique `email`.
 */
export default class extends BaseSchema {
  async up() {
    this.schema.alterTable('customers', (table) => {
      table.timestamp('email_verified_at').nullable()
      table.string('phone_e164', 16).nullable().alter()
      table.timestamp('phone_verified_at').nullable().alter()
    })
    this.schema.alterTable('customer_otp_challenges', (table) => {
      table.string('channel', 8).notNullable().defaultTo('phone')
      table.string('email', 254).nullable().unique()
      table.string('phone_e164', 16).nullable().alter()
    })
  }

  async down() {
    // Rolling back must not delete customers: stop if any account has no verified phone.
    this.defer(async (db) => {
      const row = await db
        .from('customers')
        .whereNull('phone_e164')
        .orWhereNull('phone_verified_at')
        .count('* as total')
        .first()
      if (Number(row?.total ?? 0) > 0)
        throw new Error(
          'Cannot roll back email login: some customers have no verified phone. Verify or remove them first.'
        )
      await db.from('customer_otp_challenges').where('channel', 'email').delete()
    })
    this.schema.alterTable('customer_otp_challenges', (table) => {
      table.dropUnique(['email'])
      table.dropColumn('email')
      table.dropColumn('channel')
      table.string('phone_e164', 16).notNullable().alter()
    })
    this.schema.alterTable('customers', (table) => {
      table.dropColumn('email_verified_at')
      table.string('phone_e164', 16).notNullable().alter()
      table.timestamp('phone_verified_at').notNullable().alter()
    })
  }
}

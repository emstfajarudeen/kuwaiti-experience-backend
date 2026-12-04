import { BaseSchema } from '@adonisjs/lucid/schema'

/** The booking email log now also records emails sent to the customer. */
export default class extends BaseSchema {
  async up() {
    this.schema.alterTable('rental_provider_emails', (table) => {
      table.string('audience', 16).notNullable().defaultTo('provider')
    })
  }

  async down() {
    this.schema.alterTable('rental_provider_emails', (table) => {
      table.dropColumn('audience')
    })
  }
}

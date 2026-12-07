import { BaseSchema } from '@adonisjs/lucid/schema'

/**
 * Businesses and videos keep the Google Maps link the admin pasted as their location.
 * Latitude and longitude are still stored, read from that link, for distance and map pins.
 */
export default class extends BaseSchema {
  async up() {
    for (const tableName of ['places', 'videos']) {
      this.schema.alterTable(tableName, (table) => {
        table.string('map_url', 500).nullable()
      })
    }
  }

  async down() {
    for (const tableName of ['places', 'videos']) {
      this.schema.alterTable(tableName, (table) => {
        table.dropColumn('map_url')
      })
    }
  }
}

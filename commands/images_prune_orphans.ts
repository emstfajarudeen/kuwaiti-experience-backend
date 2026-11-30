import { BaseCommand, flags } from '@adonisjs/core/ace'
import type { CommandOptions } from '@adonisjs/core/types/ace'
import db from '@adonisjs/lucid/services/db'
import { storageDisk } from '#services/storage_disk'
import { allImageKeys } from '#services/image_reference_service'
import { isManagedImageKey } from '#services/image_storage_service'

/** Files younger than this may belong to an upload whose transaction is still running. */
const GRACE_PERIOD_MS = 60 * 60 * 1000

export default class ImagesPruneOrphans extends BaseCommand {
  static commandName = 'images:prune-orphans'
  static description = 'Find or remove stored images that no record owns'
  static options: CommandOptions = { startApp: true }

  @flags.boolean({ description: 'Delete orphaned files after listing them' })
  declare delete: boolean

  async run() {
    const known = await allImageKeys()
    const profiles = await db
      .from('customers')
      .whereNotNull('profile_photo_id')
      .select('profile_photo_id')
    for (const profile of profiles) known.add(`customer-profiles/${profile.profile_photo_id}.webp`)
    // Works for both disks: the server's storage/uploads folder or the S3 bucket.
    const disk = storageDisk()
    const files: string[] = []
    try {
      let paginationToken: string | undefined
      do {
        const page = await disk.listAll('', { recursive: true, paginationToken })
        for (const item of page.objects) if (item.isFile) files.push(item.key)
        paginationToken = page.paginationToken
      } while (paginationToken)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const orphans: string[] = []
    for (const key of files) {
      const managed = isManagedImageKey(key) || /^customer-profiles\/[0-9a-f-]{36}\.webp$/.test(key)
      if (!managed || known.has(key)) continue
      const { lastModified } = await disk.getMetaData(key)
      // Never remove a file while an upload transaction may still attach it.
      if (Date.now() - lastModified.getTime() > GRACE_PERIOD_MS) orphans.push(key)
    }
    this.logger.info(`${orphans.length} managed orphaned image(s) found`)
    for (const key of orphans) {
      this.logger.info(key)
      if (this.delete) await disk.delete(key)
    }
  }
}

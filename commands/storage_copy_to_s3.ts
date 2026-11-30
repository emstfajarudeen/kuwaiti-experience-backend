import { BaseCommand, flags } from '@adonisjs/core/ace'
import type { CommandOptions } from '@adonisjs/core/types/ace'
import drive from '@adonisjs/drive/services/main'

/**
 * One-time move to S3: copies every file under storage/uploads into the S3 bucket, keeping
 * the same keys, so records keep pointing at the right files. Files already in the bucket
 * are skipped, so it is safe to run again. Local files are left in place.
 */
export default class StorageCopyToS3 extends BaseCommand {
  static commandName = 'storage:copy-to-s3'
  static description = 'Copy uploaded files from the server disk into the S3 bucket'
  static options: CommandOptions = { startApp: true }

  @flags.boolean({ description: 'Only list what would be copied' })
  declare dryRun: boolean

  async run() {
    const local = drive.use('local')
    const s3 = drive.use('s3')
    let copied = 0
    let skipped = 0
    let paginationToken: string | undefined
    do {
      const page = await local.listAll('', { recursive: true, paginationToken })
      for (const item of page.objects) {
        if (!item.isFile) continue
        if (await s3.exists(item.key)) {
          skipped++
          continue
        }
        this.logger.info(`${this.dryRun ? 'would copy' : 'copy'} ${item.key}`)
        if (!this.dryRun) await s3.putStream(item.key, await local.getStream(item.key))
        copied++
      }
      paginationToken = page.paginationToken
    } while (paginationToken)
    this.logger.success(
      `${copied} file(s) ${this.dryRun ? 'to copy' : 'copied'}, ${skipped} already in the bucket`
    )
  }
}

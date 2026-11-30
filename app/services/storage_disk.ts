import drive from '@adonisjs/drive/services/main'
import env from '#start/env'

/**
 * The disk that holds uploaded files: the server's disk or the S3 bucket (`DRIVE_DISK`).
 * Every upload, read and delete goes through this, never through a fixed disk name.
 */
export function storageDisk() {
  return drive.use()
}

/** True when uploads are plain files on this server (local disk, and always in tests). */
export function isLocalStorage() {
  return env.get('NODE_ENV') === 'test' || env.get('DRIVE_DISK', 'local') === 'local'
}

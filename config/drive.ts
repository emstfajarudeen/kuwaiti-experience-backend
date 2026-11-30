import app from '@adonisjs/core/services/app'
import { defineConfig, services } from '@adonisjs/drive'
import type { InferDriveDisks } from '@adonisjs/drive/types'
import env from '#start/env'

const uploadPath = env.get('NODE_ENV') === 'test' ? 'storage/test-uploads' : 'storage/uploads'

/**
 * Uploaded files (images, videos, profile photos, rental documents).
 *
 * DRIVE_DISK=local (default): files on the server's disk under storage/uploads.
 * DRIVE_DISK=s3: files in a private S3 bucket. They are still served through the API
 * (`/api/v1/images/...` etc.), so visibility checks keep working. Tests always use local.
 */
const diskName = env.get('NODE_ENV') === 'test' ? 'local' : env.get('DRIVE_DISK', 'local')
if (diskName === 's3' && !env.get('S3_BUCKET')) {
  throw new Error('DRIVE_DISK=s3 needs S3_BUCKET (and AWS_REGION) to be set')
}

const driveConfig = defineConfig({
  default: diskName,
  services: {
    local: services.fs({
      location: app.makePath(uploadPath),
      serveFiles: false,
      visibility: 'private',
    }),
    s3: services.s3({
      region: env.get('AWS_REGION', 'eu-north-1'),
      bucket: env.get('S3_BUCKET', ''),
      // Without keys, the AWS SDK falls back to its default chain (e.g. an EC2 instance role).
      ...(env.get('AWS_ACCESS_KEY_ID') && env.get('AWS_SECRET_ACCESS_KEY')
        ? {
            credentials: {
              accessKeyId: env.get('AWS_ACCESS_KEY_ID')!,
              secretAccessKey: env.get('AWS_SECRET_ACCESS_KEY')!.release(),
            },
          }
        : {}),
      visibility: 'private',
      // The bucket has ACLs disabled (bucket owner enforced); never send ACL headers.
      supportsACL: false,
    }),
  },
})

export default driveConfig

declare module '@adonisjs/drive/types' {
  interface DriveDisks extends InferDriveDisks<typeof driveConfig> {}
}

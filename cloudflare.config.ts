import { bindings, defineConfig, exports, triggers } from 'cf/config'
import { existsSync, readFileSync } from 'node:fs'
import { senderAddresses } from './scripts/senders.ts'

// Only non-secret settings belong in the build output. Configure optional
// credentials through Worker secrets along with the four required keys.
const filename = process.env.PDSFLARE_CONFIG || '.deployment.json'
const settings = existsSync(filename) ? JSON.parse(readFileSync(filename, 'utf8')) : {}
const name = settings.worker ?? 'pdsflare'
const allowedSenderAddresses = senderAddresses(settings.vars)
const vars = Object.entries(settings.vars ?? {}).map(([key, value]) => {
  if (
    !/^PDS_[A-Z0-9_]+$/.test(key) ||
    /SECRET|PASSWORD|PRIVATE_KEY|ADMIN_TOKEN|ACCESS_KEY|SMTP_URL|BYPASS_KEY|BYPASS_IPS|TOKEN_SALT/.test(
      key,
    ) ||
    typeof value !== 'string'
  ) {
    throw new Error('Invalid public Worker setting ' + key)
  }
  return [key, bindings.text(value)]
})

export default defineConfig({
  worker: {
    name,
    entrypoint: './dist/worker.mjs',
    compatibilityDate: '2026-12-22',
    compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
    workersDev: false,
    previewUrls: false,
    observability: {
      enabled: true,
      redactQueryString: true,
      traces: { enabled: true, headSamplingRate: 0.05 },
    },
    limits: { cpuMs: 300000, subrequests: 10000 },
    assets: { runWorkerFirst: true, htmlHandling: 'none' },
    triggers: [
      triggers.scheduled({ schedule: '* * * * *' }),
      ...(settings.routes ?? []).map((pattern: string) => triggers.fetch({ pattern })),
    ],
    exports: {
      PdsDatabase: exports.durableObject({ storage: 'sqlite' }),
      Federation: exports.durableObject({ storage: 'sqlite' }),
      Metrics: exports.durableObject({ storage: 'sqlite' }),
      Jobs: exports.durableObject({ storage: 'sqlite' }),
      AuthState: exports.durableObject({ storage: 'sqlite' }),
    },
    env: {
      BLOBS: bindings.r2({ name: settings.bucket ?? name + '-blobs' }),
      ASSETS: bindings.assets(),
      EMAIL: bindings.sendEmail(allowedSenderAddresses.length ? { allowedSenderAddresses } : {}),
      PDS_HOSTNAME: bindings.text(settings.hostname ?? 'pds.invalid'),
      PDS_BLOB_UPLOAD_LIMIT: bindings.text('100000000'),
      PDS_INVITE_REQUIRED: bindings.text('true'),
      PDS_RATE_LIMITS_ENABLED: bindings.text('true'),
      PDS_JWT_SECRET: bindings.secret(),
      PDS_ADMIN_PASSWORD: bindings.secret(),
      ...(settings.vars?.PDS_PLC_ROTATION_KEY_KMS_KEY_ID
        ? {}
        : { PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX: bindings.secret() }),
      ...(settings.vars?.PDS_MAINTENANCE_MODE ? { PDS_MAINTENANCE_SECRET: bindings.secret() } : {}),
      ...Object.fromEntries(
        (settings.secrets ?? []).map((key: string) => {
          if (
            !/^(PDS_[A-Z0-9_]+|AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN|REGION|DEFAULT_REGION))$/.test(
              key,
            )
          )
            throw new Error('Invalid secret binding')
          return [key, bindings.secret()]
        }),
      ),
      PDS_KEY_ENCRYPTION_SECRET: bindings.secret(),
      ...Object.fromEntries(vars),
    },
  },
})

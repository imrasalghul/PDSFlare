import { observe } from './coverage.mjs'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { randomBytes } from 'node:crypto'
import { resolve } from 'node:path'

const secret = () => randomBytes(32).toString('hex')
export function testBindings(overrides = {}) {
  return {
    PDS_HOSTNAME: 'localhost',
    PDS_PORT: '8787',
    PDS_DEV_MODE: 'true',
    PDS_KEY_ENCRYPTION_SECRET: secret(),
    PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX: secret(),
    PDS_ADMIN_PASSWORD: secret(),
    PDS_JWT_SECRET: secret(),
    PDS_DID_PLC_URL: 'https://plc.test',
    PDS_LOCAL_DIAGNOSTICS: 'true',
    ...overrides,
  }
}

export function worker(bindings = testBindings(), options = {}) {
  return observe(
    new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        scriptPath: resolve('dist/worker.mjs'),
        compatibilityDate: '2026-12-17',
        compatibilityFlags: [
          'nodejs_compat',
          'global_fetch_strictly_public',
          'fetch_redirect_error',
        ],
        durableObjects: {
          DB: { className: 'PdsDatabase', useSQLite: true },
          FEDERATION: { className: 'Federation', useSQLite: true },
          METRICS: { className: 'Metrics', useSQLite: true },
          JOBS: { className: 'Jobs', useSQLite: true },
          AUTH: { className: 'AuthState', useSQLite: true },
        },
        r2Buckets: ['BLOBS'],
        bindings,
        assets: {
          binding: 'ASSETS',
          directory: resolve('dist/assets'),
          run_worker_first: true,
          routerConfig: { has_user_worker: true },
        },
        outboundService: () => new Response('Unconfigured fixture', { status: 502 }),
        ...options,
      }),
    ),
    options,
  )
}

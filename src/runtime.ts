import { AsyncLocalStorage } from 'node:async_hooks'

declare global {
  interface Env {
    DB: DurableObjectNamespace<import('./database').PdsDatabase>
    AUTH: DurableObjectNamespace<import('./auth/replay').AuthState>
    FEDERATION: DurableObjectNamespace<import('./federation/state').Federation>
    BLOBS: R2Bucket
    ASSETS: Fetcher
    EMAIL?: SendEmail
    METRICS: DurableObjectNamespace<import('./monitoring').Metrics>
    JOBS: DurableObjectNamespace<import('./jobs').Jobs>
    PDS_KEY_ENCRYPTION_SECRET: string
    PDS_HOSTNAME: string
    PDS_JWT_SECRET: string
    PDS_ADMIN_PASSWORD: string
    PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX?: string
    [setting: `PDS_${string}`]: string | undefined
  }
}

interface RequestRuntime {
  env: Env
  waitUntil(task: Promise<unknown>): void
}

const contexts = new AsyncLocalStorage<RequestRuntime>()
export function runtime(): RequestRuntime {
  const current = contexts.getStore()
  if (!current) throw new Error('PDS operation outside a Worker request')
  return current
}

export function withRuntime<T>(env: Env, ctx: Pick<ExecutionContext, 'waitUntil'>, fn: () => T) {
  return contexts.run({ env, waitUntil: (task) => ctx.waitUntil(task) }, fn)
}

// cf/config publishes all the local SQLite classes in the Worker exports.
// Use their automatic loopback namespaces, including in Durable Object alarms.
// Miniflare can also expose explicit names for the test fixture's DB inspection.
export function withNamespaces(env: Env, loopback: unknown): Env {
  const classes = loopback as Record<string, DurableObjectNamespace>
  return Object.assign(Object.create(env), {
    DB: classes.PdsDatabase ?? env.DB,
    JOBS: classes.Jobs ?? env.JOBS,
    FEDERATION: classes.Federation ?? env.FEDERATION,
    AUTH: classes.AuthState ?? env.AUTH,
    METRICS: classes.Metrics ?? env.METRICS,
  })
}

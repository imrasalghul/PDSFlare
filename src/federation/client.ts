import type {
  ProxyLimiterObserver,
  ProxyLimiterOptions,
  ProxyLimitExceededError,
} from 'pds-upstream/proxy-limiter.js'
import { runtime } from '../runtime'

export async function acquireRemote(
  options: ProxyLimiterOptions,
  observer: ProxyLimiterObserver | undefined,
  Rejection: typeof ProxyLimitExceededError,
) {
  const context = runtime()
  const stub = context.env.FEDERATION.getByName('appview')
  const result = await stub.acquire(options)
  try {
    if (result.ok) observer?.granted(result.waitMs)
    else observer?.rejected(result.reason)
  } catch {
    // Metrics cannot change whether a request is sent.
  }
  if (!result.ok) throw new Rejection(result.retryAfterMs)
  let released = false
  return () => {
    if (released || !options.maxConcurrentRequests) return
    released = true
    context.waitUntil(stub.release(result.id))
  }
}

export function claimCrawl(hostname: string, interval: number) {
  return runtime().env.FEDERATION.getByName(`crawler:${hostname}`).claimCrawl(interval)
}

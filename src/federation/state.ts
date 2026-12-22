import { DurableObject } from 'cloudflare:workers'
import type { ProxyLimiterOptions } from 'pds-upstream/proxy-limiter.js'

type Grant =
  | { ok: true; id: string; waitMs: number }
  | { ok: false; reason: 'queue_full' | 'queue_timeout'; retryAfterMs: number }

interface Waiter {
  options: ProxyLimiterOptions
  since?: number
  resolve: (grant: Grant) => void
  expiry?: ReturnType<typeof setTimeout>
}

// A single instance owns each upstream budget. Queued RPCs live only as long
// as the requests. The one-second window and unreleased slots survive eviction.
export class Federation extends DurableObject<Env> {
  private readonly pending: Waiter[] = []
  private wake?: ReturnType<typeof setTimeout>

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS grants (
        id TEXT PRIMARY KEY, issued INTEGER NOT NULL, held_until INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS grants_issued ON grants(issued);
      CREATE INDEX IF NOT EXISTS grants_held ON grants(held_until);
    `)
  }

  claimCrawl(interval: number): boolean {
    const kv = this.ctx.storage.kv
    const previous = kv.get<number>('lastCrawl')
    const now = Date.now()
    if (previous !== undefined && previous >= now - interval) return false
    kv.put('lastCrawl', now)
    return true
  }

  acquire(options: ProxyLimiterOptions): Promise<Grant> {
    return new Promise((resolve) => {
      const waiter: Waiter = { options, resolve }
      this.pending.push(waiter)
      this.pump()
      // An empty queue with the cap set to zero may still grant immediately.
      if (this.pending.at(-1) !== waiter) return
      if (this.pending.length > options.maxQueuedRequests) {
        this.pending.pop()
        if (!this.pending.length) clearTimeout(this.wake)
        this.reject(waiter, 'queue_full')
      } else {
        // An immediate grant has no queue time, including when storage
        // advances the runtime clock during the initial eligibility check.
        waiter.since = Date.now()
        waiter.expiry = setTimeout(() => {
          const index = this.pending.indexOf(waiter)
          if (index === -1) return
          this.pending.splice(index, 1)
          this.reject(waiter, 'queue_timeout')
          this.pump()
        }, options.maxQueueMs)
      }
    })
  }

  release(id: string) {
    this.ctx.storage.sql.exec('UPDATE grants SET held_until = 0 WHERE id = ?', id)
    this.pump()
  }

  private reject(waiter: Waiter, reason: 'queue_full' | 'queue_timeout') {
    const rate = waiter.options.maxRequestsPerSecond
    const drainMs = rate ? Math.ceil((this.pending.length / rate) * 1000) : 0
    waiter.resolve({ ok: false, reason, retryAfterMs: Math.max(1000, drainMs) })
  }

  private pump() {
    clearTimeout(this.wake)
    const sql = this.ctx.storage.sql
    const now = Date.now()
    sql.exec('DELETE FROM grants WHERE issued <= ? AND held_until <= ?', now - 1000, now)
    while (this.pending.length) {
      const { options } = this.pending[0]
      const cap = options.maxConcurrentRequests
      const rate = options.maxRequestsPerSecond
      if (cap > 0) {
        const { count, first } = sql
          .exec<{
            count: number
            first: number
          }>(
            'SELECT count(*) AS count, min(held_until) AS first FROM grants WHERE held_until > ?',
            now,
          )
          .one()
        if (count >= cap) {
          this.wake = setTimeout(() => this.pump(), first - now)
          return
        }
      }
      if (rate > 0) {
        const { count, first } = sql
          .exec<{
            count: number
            first: number
          }>(
            'SELECT count(*) AS count, min(issued) AS first FROM grants WHERE issued > ?',
            now - 1000,
          )
          .one()
        if (count >= rate) {
          this.wake = setTimeout(() => this.pump(), first + 1000 - now)
          return
        }
      }
      const id = crypto.randomUUID()
      // Bound abandoned slots if the caller disappears before its finally block.
      const lease = Math.max(60_000, Number(this.env.PDS_PROXY_HEADERS_TIMEOUT || 0) + 10_000)
      sql.exec('INSERT INTO grants VALUES (?, ?, ?)', id, now, cap ? now + lease : 0)
      const waiter = this.pending.shift()!
      clearTimeout(waiter.expiry)
      waiter.resolve({ ok: true, id, waitMs: waiter.since === undefined ? 0 : now - waiter.since })
    }
  }
}

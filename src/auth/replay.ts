import { createHmac } from 'node:crypto'
import { DurableObject } from 'cloudflare:workers'
import type { ReplayStore as OAuthReplayStore } from '@atproto/oauth-provider/store'
import { MemoryRateLimiter, type RateLimiterOptions } from '@atproto/xrpc-server'
import { RateLimiterRes } from 'rate-limiter-flexible'
import { runtime } from '../runtime'

// Keep IP addresses, login identifiers, and proof material out of object names
// and storage. Partition by digest so requests for a given key always serialize.
function locate(kind: 'replay' | 'limit', namespace: string, key: string) {
  const { env } = runtime()
  const digest = createHmac('sha256', Buffer.from(env.PDS_KEY_ENCRYPTION_SECRET, 'hex'))
    .update(JSON.stringify(['auth-v1', kind, namespace, key]))
    .digest('hex')
  return { digest, shard: env.AUTH.getByName(`auth-v1:${digest.slice(0, 2)}`) }
}

export class ReplayStore implements OAuthReplayStore {
  async unique(namespace: string, nonce: string, timeFrame: number) {
    const { digest, shard } = locate('replay', namespace, nonce)
    return shard.unique(digest, timeFrame)
  }
}

// Preserve XRPC's key/point overrides, duration rounding, rejection types,
// and onError policy. Only the two storage operations it uses change.
export class Limits<C = unknown> extends MemoryRateLimiter<C> {
  constructor(options: RateLimiterOptions<C>) {
    super(options)
    const { limiter } = this
    limiter.consume = async (key, points = 1) => {
      const { digest, shard } = locate('limit', limiter.keyPrefix, String(key))
      const { consumed, remainingMs, first } = await shard.consume(
        digest,
        points,
        limiter.msDuration,
      )
      const result = new RateLimiterRes(
        Math.max(limiter.points - consumed, 0),
        remainingMs,
        consumed,
        first,
      )
      if (consumed > limiter.points) throw result
      return result
    }
    limiter.delete = async (key) => {
      const { digest, shard } = locate('limit', limiter.keyPrefix, String(key))
      return shard.reset(digest)
    }
  }
}

type Entry = { amount: number; expires: number | null }
const SWEEP_MS = 15 * 60_000

export class AuthState extends DurableObject<Env> {
  private readonly sql: SqlStorage

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    this.sql.exec(`CREATE TABLE IF NOT EXISTS auth_state (
      digest TEXT PRIMARY KEY, amount INTEGER NOT NULL, expires INTEGER
    )`)
    this.sql.exec('CREATE INDEX IF NOT EXISTS auth_expiry ON auth_state (expires)')
  }

  private read(digest: string): Entry | undefined {
    return this.sql
      .exec<Entry>('SELECT amount, expires FROM auth_state WHERE digest = ?', digest)
      .toArray()[0]
  }

  private write(digest: string, amount: number, expires: number | null) {
    this.sql.exec(
      `INSERT INTO auth_state (digest, amount, expires) VALUES (?, ?, ?)
      ON CONFLICT (digest) DO UPDATE SET amount = excluded.amount, expires = excluded.expires`,
      digest,
      amount,
      expires,
    )
  }

  async unique(digest: string, timeFrame: number) {
    const now = Date.now()
    const expires = now + timeFrame
    const unique = this.ctx.storage.transactionSync(() => {
      const previous = this.read(digest)
      // The upstream memory store refreshes the TTL even on duplicate proofs.
      this.write(digest, 1, expires)
      return previous?.expires == null || previous.expires < now
    })
    await this.scheduleCleanup(expires)
    return unique
  }

  async consume(digest: string, points: number, durationMs: number) {
    const now = Date.now()
    const { consumed, expires, first } = this.ctx.storage.transactionSync(() => {
      const previous = this.read(digest)
      const first = !previous || (previous.expires !== null && previous.expires <= now)
      const expires = first ? (durationMs > 0 ? now + durationMs : null) : previous.expires
      const consumed = first ? points : previous.amount + points
      this.write(digest, consumed, expires)
      return { consumed, expires, first }
    })
    if (first && expires !== null) await this.scheduleCleanup(expires)
    return { consumed, remainingMs: expires === null ? -1 : expires - now, first }
  }

  reset(digest: string) {
    return this.sql.exec('DELETE FROM auth_state WHERE digest = ?', digest).rowsWritten > 0
  }

  // Expiration is enforced on access. Group physical deletions into bounded
  // batches, including when a shard stops receiving requests.
  private async scheduleCleanup(expires: number) {
    const next = (Math.floor(expires / SWEEP_MS) + 1) * SWEEP_MS
    const alarm = await this.ctx.storage.getAlarm()
    if (alarm === null || next < alarm) await this.ctx.storage.setAlarm(next)
  }

  async alarm() {
    const now = Date.now()
    this.sql.exec(
      `DELETE FROM auth_state WHERE digest IN (
      SELECT digest FROM auth_state WHERE expires < ? ORDER BY expires LIMIT 1000
    )`,
      now,
    )
    const { next } = this.sql
      .exec<{ next: number | null }>('SELECT min(expires) AS next FROM auth_state')
      .one()
    if (next !== null) {
      if (next < now) await this.ctx.storage.setAlarm(now + 1000)
      else await this.scheduleCleanup(next)
    }
  }
}

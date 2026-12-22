import { sql, type Kysely } from 'kysely'
import type { Statement } from '../database'

const pending = 'syncerPending'
const retryWindow = 72 * 60 * 60 * 1000
const pageSize = 25

// Capture the recipients by SELECT inside the actor's original SQLite
// transaction. No endpoint or token has to survive in a request closure.
// We only need a private table on actors which have owed a notice.
export async function stageSyncerWrites(
  db: Kysely<unknown>,
  space: string,
  notice: unknown,
  deleted: boolean,
) {
  const now = Date.now()
  const cutoff = new Date(now).toISOString()
  const filter = deleted
    ? sql`space = ${space}`
    : sql`space = ${space} AND expiresAt <= ${cutoff} AND expiryNotified = 0`
  const present =
    await sql`SELECT 1 FROM space_notify_registration WHERE ${filter} LIMIT 1`.execute(db)
  if (!present.rows.length) return
  await sql`CREATE TABLE IF NOT EXISTS pdsflare_syncer_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT, space TEXT NOT NULL, endpoint TEXT NOT NULL, token TEXT NOT NULL,
    noticeJson TEXT NOT NULL, createdAt INTEGER NOT NULL, deleted INTEGER NOT NULL
  )`.execute(db)
  await sql`INSERT INTO pdsflare_syncer_outbox (space, endpoint, token, noticeJson, createdAt, deleted)
    SELECT space, endpoint, token, ${JSON.stringify(notice)}, ${now}, ${Number(deleted)}
    FROM space_notify_registration WHERE ${filter}`.execute(db)
  if (!deleted) {
    await sql`UPDATE space_notify_registration SET expiryNotified = 1 WHERE ${filter}`.execute(db)
  }
}

export function mayHaveSyncerWrites(statements: Statement[]) {
  return statements.some(({ sql }) => /^\s*INSERT INTO pdsflare_syncer_outbox\b/i.test(sql))
}

export function markSyncerWrites(ctx: DurableObjectState, statements: Statement[]) {
  if (!mayHaveSyncerWrites(statements)) return false
  ctx.storage.kv.put(pending, true)
  return true
}

export function hasSyncerWrites(ctx: DurableObjectState) {
  return ctx.storage.kv.get(pending) === true
}

type Notice = {
  id: number
  space: string
  endpoint: string
  token: string
  noticeJson: string
  createdAt: number
  deleted: number
}

function deliver(row: Notice): Statement {
  // A deletion replaces a pending expiry. Retrying an unacknowledged handoff
  // must preserve a previously scheduled retry and its original expiry.
  const conflict = row.deleted
    ? `UPDATE SET noticeJson=excluded.noticeJson, attempts=0,
         retryAt=CASE WHEN retryAt=excluded.retryAt THEN retryAt+1 ELSE excluded.retryAt END,
         expiresAt=excluded.expiresAt WHERE noticeJson<>excluded.noticeJson`
    : 'NOTHING'
  return {
    sql: `INSERT INTO space_syncer_notification_retry
      (space,endpoint,token,noticeJson,attempts,retryAt,expiresAt) VALUES (?,?,?,?,0,?,?)
      ON CONFLICT(space,endpoint,token) DO ${conflict}`,
    args: [
      row.space,
      row.endpoint,
      row.token,
      row.noticeJson,
      row.createdAt,
      row.createdAt + retryWindow,
    ],
  }
}

// Transfer a bounded page to the native retry table before acknowledging
// the actor rows. A lost RPC response can replay an already delivered notice.
export async function flushSyncerWrites(ctx: DurableObjectState, env: Env) {
  const { sql, kv } = ctx.storage
  const rows = sql
    .exec<Notice>('SELECT * FROM pdsflare_syncer_outbox ORDER BY id LIMIT ?', pageSize)
    .toArray()
  if (rows.length) {
    const incarnation = kv.get<string>('incarnation')
    const did = kv.get<string>('name')?.slice(6)
    const fences = did && incarnation ? [{ did, incarnation }] : []
    const result = await env.DB.getByName('directory').query(
      rows.map(deliver),
      false,
      undefined,
      [],
      undefined,
      fences,
    )
    // AUTOINCREMENT protects concurrent flushes of the same store. A
    // recreated account starts from row 1 again, so also check the store.
    if (kv.get('hidden') || kv.get('incarnation') !== incarnation || !hasSyncerWrites(ctx)) return
    if ('error' in result) throw new Error('Failed to enqueue syncer notices')
    ctx.waitUntil(env.JOBS.getByName('notifications').ensure(Date.now()))
    sql.exec('DELETE FROM pdsflare_syncer_outbox WHERE id<=?', rows.at(-1)!.id)
  }
  if (sql.exec('SELECT 1 FROM pdsflare_syncer_outbox LIMIT 1').toArray().length) {
    await ctx.storage.setAlarm(Date.now())
  } else {
    kv.delete(pending)
  }
}

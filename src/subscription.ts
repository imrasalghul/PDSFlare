import { subscriptionBatch } from './monitoring/subscriptions'
import { decode, encode, type LexValue } from '@atproto/lex-cbor'
import { l } from '@atproto/lex-schema'
import { $params, $nsid } from 'pds-upstream/lexicons/com/atproto/sync/subscribeRepos.js'
import type { RepoSeqInsert } from 'pds-upstream/sequencer/db/schema.js'

function frame(type: string, body: LexValue) {
  return Buffer.concat([encode(type ? { op: 1, t: '#' + type } : { op: -1 }), encode(body)])
}

type Batch = ReturnType<typeof subscriptionBatch>
const bufferedFrames = new WeakMap<WebSocket, number>()
const maxBufferedBytes = 4 * 1024 * 1024

function slow(socket: WebSocket) {
  try {
    socket.send(frame('', { error: 'ConsumerTooSlow', message: 'Stream consumer too slow' }))
    socket.close(1008, 'ConsumerTooSlow')
  } catch {
    /* Already closed */
  }
}
function visible(evt: RepoSeqInsert) {
  // Old sequencers can contain legacy handle events. The pinned
  // parseRepoSeqRows ignores any event outside these four families.
  return !evt.invalidated && ['append', 'sync', 'identity', 'account'].includes(evt.eventType)
}

// The native live outbox checks an entire incoming batch before yielding
// its first frame. A Worker socket's bufferedAmount can still be zero while
// synchronous sends are queued in the same Durable Object turn.
export function sendEvents(
  sockets: WebSocket[],
  seqs: number[],
  events: RepoSeqInsert[],
  batch: Batch,
  maxBuffer: number,
) {
  const count = events.reduce((total, evt) => total + Number(visible(evt)), 0)
  if (!count) return
  const ready = sockets.filter((socket) => {
    const pending = socket.bufferedAmount ? (bufferedFrames.get(socket) ?? 0) : 0
    if (pending + count <= maxBuffer) return true
    slow(socket)
    return false
  })
  events.forEach((evt, i) => sendEvent(ready, seqs[i], evt, batch, maxBuffer))
}

function sendEvent(
  sockets: WebSocket[],
  seq: number,
  evt: RepoSeqInsert,
  batch: Batch,
  maxBuffer: number,
) {
  if (!sockets.length || !visible(evt)) return
  const type = evt.eventType === 'append' ? 'commit' : evt.eventType
  const body = decode(new Uint8Array(evt.event))
  if (body === null || typeof body !== 'object') throw new Error('Invalid event body')
  const bytes = frame(type, { seq, time: evt.sequencedAt, ...body })
  for (const socket of sockets) {
    try {
      const pending = socket.bufferedAmount ? (bufferedFrames.get(socket) ?? 0) : 0
      if (pending >= maxBuffer || socket.bufferedAmount >= maxBufferedBytes) {
        slow(socket)
        continue
      }
      socket.send(bytes)
      bufferedFrames.set(socket, pending + 1)
      batch?.emitted(type, 'ops' in body && Array.isArray(body.ops) ? body.ops.length : 0)
    } catch {
      slow(socket)
    }
  }
}

export function subscribe(ctx: DurableObjectState, req: Request, env: Env) {
  const { 0: client, 1: socket } = new WebSocketPair()
  const { sql } = ctx.storage
  ctx.acceptWebSocket(socket)
  const response = new Response(null, { status: 101, webSocket: client })
  const fail = (error: string, message: string) => {
    socket.send(frame('', { error, message }))
    socket.close(1008, error)
    return response
  }
  // The upgrade bypasses XRPC's HTTP verifier. Apply its generated parameter
  // schema so duplicate, empty and out-of-range cursors have native semantics.
  let cursor: number | undefined
  try {
    cursor = $params.fromURLSearchParams(new URL(req.url).searchParams).cursor
  } catch (error) {
    if (!(error instanceof l.LexValidationError)) throw error
    const issues = error.issues.map((issue) => issue.message).join(', ')
    return fail('InvalidRequest', `Invalid ${$nsid} params: ${issues}`)
  }
  if (cursor === undefined) return response
  const head = sql.exec<{ n: number }>('select coalesce(max(seq),0) n from repo_seq').one().n
  if (cursor > head) return fail('FutureCursor', 'Cursor in the future.')
  const threshold = new Date(
    Date.now() - Number(env.PDS_REPO_BACKFILL_LIMIT_MS ?? 86400000),
  ).toISOString()
  const first = sql
    .exec<{
      t: string
    }>('select sequencedAt t from repo_seq where seq>? order by seq limit 1', cursor)
    .toArray()[0]
  let start = cursor
  if (first && first.t < threshold) {
    const batch = subscriptionBatch(ctx, env)
    batch?.emitted('info')
    batch?.flush()
    socket.send(
      frame('info', {
        name: 'OutdatedCursor',
        message: 'Requested cursor exceeded limit. Possibly missing events',
      }),
    )
    const firstRecent = sql
      .exec<{
        n: number
      }>(
        'select seq n from repo_seq where sequencedAt>=? order by sequencedAt asc limit 1',
        threshold,
      )
      .toArray()[0]
    if (!firstRecent) return response
    start = firstRecent.n - 1
  }
  if (start < head) {
    socket.serializeAttachment({ replaying: true })
    ctx.waitUntil(replay(ctx, socket, env, start).catch(() => slow(socket)))
  }
  return response
}

type EventRow = {
  seq: number
  did: string
  eventType: RepoSeqInsert['eventType']
  event: ArrayBuffer
  sequencedAt: string
}
async function replay(ctx: DurableObjectState, socket: WebSocket, env: Env, after: number) {
  // Never hold the entire backfill or a SQLite cursor over an await. While the
  // attachment is set, concurrent appends land in SQL only for this consumer.
  // AsyncBuffer treats a configured zero as no frame-count limit. Keep
  // the page and byte bounds even when the operator disables that limit.
  const max = Math.max(1, Number(env.PDS_MAX_SUBSCRIPTION_BUFFER ?? 500) || Infinity)
  const limit = Math.min(128, max)
  let stalled = 0
  while (socket.readyState === WebSocket.OPEN) {
    const batch = subscriptionBatch(ctx, env)
    let count = 0,
      bytes = 0
    const rows = ctx.storage.sql.exec<EventRow>(
      'select seq,did,eventType,event,sequencedAt from repo_seq where seq>? and invalidated=0 order by seq limit ?',
      after,
      limit,
    )
    for (const row of rows) {
      sendEvent([socket], row.seq, { ...row, event: new Uint8Array(row.event) }, batch, max)
      after = row.seq
      count++
      bytes += row.event.byteLength
      if (bytes >= 1024 * 1024) break
    }
    batch?.flush()
    if (count < limit && bytes < 1024 * 1024) {
      // No yield between observing the tail and joining live delivery.
      socket.serializeAttachment(null)
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 0))
    while (socket.bufferedAmount > 0) {
      if (++stalled >= 3000) return slow(socket)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    stalled = 0
  }
}

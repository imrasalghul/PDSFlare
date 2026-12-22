import {
  mayHaveSyncerWrites,
  markSyncerWrites,
  hasSyncerWrites,
  flushSyncerWrites,
} from './jobs/outbox'
import {
  enabled as metricsEnabled,
  subscriptionBatch,
  readSubscriptionMetrics,
} from './monitoring/subscriptions'
import { withNamespaces } from './runtime'
import { BlobOperations, type BlobCommand } from './storage/blob-operations'
import {
  ActorDeletion,
  deletionPage,
  indexHidden,
  prepareDeletionIndex,
  rejectPendingBackup,
  type DirectoryFence,
  type HiddenStore,
} from './storage/deletion'
import {
  prepareTables,
  restoreRows,
  restoreSequence,
  readRows,
  statistics,
  type RestoreBatch,
  type ReadBatch,
} from './migration/tables'
import { DurableObject } from 'cloudflare:workers'
import { createHmac } from 'node:crypto'
import type { RepoSeqInsert } from 'pds-upstream/sequencer/db/schema.js'
import { decode, encode } from '@atproto/lex-cbor'
import { fitBindings } from './statements'
import schema from '../dist/schema.json'
import { sendEvents, subscribe } from './subscription'

export type SqlValue = string | number | null | Uint8Array
export interface Statement {
  sql: string
  args: SqlValue[]
}
type Row = Record<string, SqlValue | ArrayBuffer>
type Result = {
  rows: Row[]
  revision: string
  incarnation?: string
  lastId: number
  changes: number
  returning: boolean
  mutation: boolean
}
type Failure = { error: string; code: string }
type Role = keyof typeof schema
const uncommitted = new Error('preview')
function isDeletion(event: RepoSeqInsert) {
  return (
    !event.invalidated &&
    event.eventType === 'account' &&
    decode<{ status?: string }>(new Uint8Array(event.event)).status === 'deleted'
  )
}
const extras: Record<Role, string> = {
  actor: `CREATE TABLE pdsflare_actor (id INTEGER PRIMARY KEY CHECK(id=1), signing BLOB NOT NULL, kem BLOB, plc BLOB);
    CREATE TABLE pdsflare_pending (id INTEGER PRIMARY KEY, token TEXT UNIQUE NOT NULL, events BLOB NOT NULL)`,
  directory:
    'CREATE TABLE pdsflare_reservation (kind TEXT NOT NULL, name TEXT NOT NULL, sealed BLOB NOT NULL, PRIMARY KEY(kind,name))',
  sequencer: 'CREATE TABLE pdsflare_delivered (token TEXT PRIMARY KEY, sequences TEXT NOT NULL)',
  cache: '',
}

function execute(sql: SqlStorage, stmt: Statement) {
  let rows: Row[] = [],
    changes = 0,
    lastId = 0,
    returning = false
  const mutation = !/^\s*(?:select|explain)\b/i.test(stmt.sql)
  for (const part of fitBindings(stmt)) {
    const params = part.args.map((v) => (v instanceof Uint8Array ? Uint8Array.from(v).buffer : v))
    const cursor = sql.exec(part.sql, ...params)
    const output = cursor.toArray()
    if (cursor.columnNames.length) returning = true
    rows = rows.concat(output)
    if (mutation && !returning) {
      const stats = sql
        .exec<{ n: number; id: number }>('select changes() n, last_insert_rowid() id')
        .one()
      changes += stats.n
      lastId = stats.id
    }
  }
  return { rows, mutation, changes, lastId, returning }
}

// Each identity has its own object and SQL tables. Other logical databases
// (the account directory, sequencer and DID cache) each have their own object.
export class PdsDatabase extends DurableObject<Env> {
  private readonly blobOps = new BlobOperations()
  private readonly removal: ActorDeletion

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, withNamespaces(env, ctx.exports))
    this.removal = new ActorDeletion(ctx, this.env, this.blobOps)
  }
  private get sql() {
    return this.ctx.storage.sql
  }
  private get kv() {
    return this.ctx.storage.kv
  }
  private get role(): Role {
    const name = this.ctx.id.name ?? this.kv.get<string>('name')
    if (name?.startsWith('actor:did:')) return 'actor'
    if (name === 'directory' || name === 'sequencer' || name === 'cache') return name
    throw new Error('Unknown PDS database')
  }
  blobOperation(op: BlobCommand, incarnation?: string) {
    if (this.role !== 'actor') throw new Error('Expected actor')
    if (this.removal.blocked || this.stale(incarnation)) throw new Error('Repo not found')
    this.initialize()
    return this.blobOps.run(
      this.ctx,
      this.env.BLOBS,
      this.kv.get<string>('name')!.slice(6),
      op,
      () => this.bump(),
    )
  }
  private initialize() {
    if (this.kv.get('schema') === 1) {
      // Upgrade a pre-0.7.2 object in place. The native tables have not
      // changed. These markers belong only to the Worker.
      if (this.role === 'actor' && !this.kv.get('incarnation')) {
        this.kv.put('incarnation', crypto.randomUUID())
        this.kv.put('changedAt', Date.now())
      }
      if (this.role === 'directory' && !this.kv.get('deletionIndex')) {
        prepareDeletionIndex(this.sql)
        this.kv.put('deletionIndex', true)
      }
      return
    }
    const role = this.role
    this.ctx.storage.transactionSync(() => {
      const start = schema[role]
      for (const ddl of start.ddl) this.sql.exec(ddl)
      for (const { table, row } of start.seeds) {
        const fields = Object.keys(row)
        this.sql.exec(
          'insert into "' +
            table +
            '" (' +
            fields.map((f) => '"' + f + '"').join(',') +
            ') values (' +
            fields.map(() => '?').join(',') +
            ')',
          ...Object.values(row),
        )
      }
      if (extras[role]) this.sql.exec(extras[role])
      if (role === 'actor') this.kv.put('incarnation', crypto.randomUUID())
      if (role === 'directory') {
        prepareDeletionIndex(this.sql)
        this.kv.put('deletionIndex', true)
      }
      this.kv.put('name', this.ctx.id.name)
      this.kv.put('revision', crypto.randomUUID())
      this.kv.put('schema', 1)
    })
  }
  private get revision() {
    return this.kv.get<string>('revision')!
  }
  private checkEncryptionKey() {
    if (this.role !== 'directory') return
    const key = this.env.PDS_KEY_ENCRYPTION_SECRET
    if (!/^[a-f0-9]{64}$/i.test(key)) throw new Error('Invalid key encryption setting')
    const verification = createHmac('sha256', Buffer.from(key, 'hex'))
      .update('pdsflare/directory/key-check/v1')
      .digest('hex')
    const saved = this.kv.get<string>('keyCheck')
    if (saved === undefined) this.kv.put('keyCheck', verification)
    else if (saved !== verification) throw new Error('Incorrect PDS key encryption setting')
  }
  private bump() {
    this.kv.put('revision', crypto.randomUUID())
    this.kv.put('written', true)
    if (this.role === 'actor') this.kv.put('changedAt', Date.now())
  }
  private stale(incarnation?: string) {
    return incarnation !== undefined && incarnation !== this.kv.get('incarnation')
  }

  actorState() {
    if (this.role !== 'actor') throw new Error('Expected actor')
    const hidden = this.removal.hidden
    if (this.removal.blocked)
      return {
        exists: false,
        deleting: true,
        hiddenAt: hidden?.hiddenAt,
        incarnation: hidden?.incarnation,
      }
    if (!this.kv.get('schema')) return { exists: false, deleting: false }
    this.initialize()
    const unreadable =
      this.sql
        .exec(
          "SELECT 1 FROM sqlite_schema WHERE type='table' AND name IN ('kysely_migration','pdsflare_actor')",
        )
        .toArray().length !== 2
    const exists =
      unreadable || this.sql.exec('SELECT 1 FROM pdsflare_actor WHERE id=1').toArray().length > 0
    return {
      exists,
      unreadable,
      deleting: false,
      incarnation: this.kv.get<string>('incarnation'),
      changedAt: exists ? (this.kv.get<number>('changedAt') ?? 0) : undefined,
    }
  }

  hideActor(incarnation?: string) {
    if (this.role !== 'actor' || this.stale(incarnation)) throw new Error('Expected current actor')
    this.initialize()
    return this.removal.hide(
      this.kv.get<string>('name')!.slice(6),
      this.kv.get<string>('incarnation')!,
      () => this.bump(),
    )
  }

  removeHidden(incarnation: string, immediate = false) {
    if (this.role !== 'actor') throw new Error('Expected actor')
    const task = this.removal.sweep(incarnation, immediate)
    this.ctx.waitUntil(task.catch(() => {}))
    return task
  }

  recordDeletion(marker: HiddenStore) {
    if (this.role !== 'directory' || this.env.PDS_MAINTENANCE_MODE || !this.available())
      throw new Error('Deletion disabled')
    if (this.kv.get('removed:' + marker.incarnation)) throw new Error('Actor already removed')
    return indexHidden(this.sql, marker)
  }

  finishDeletion(incarnation: string) {
    if (this.role !== 'directory' || this.env.PDS_MAINTENANCE_MODE || !this.available())
      throw new Error('Deletion disabled')
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM pdsflare_deletion WHERE incarnation=?', incarnation)
      this.kv.put('removed:' + incarnation, true)
    })
  }

  listDeletions(after = '') {
    if (this.role !== 'directory') throw new Error('Expected directory')
    this.initialize()
    return deletionPage(this.sql, after)
  }

  available() {
    this.initialize()
    if (
      this.env.PDS_REQUIRE_RESTORE === 'true' &&
      this.env.PDS_MAINTENANCE_MODE !== 'import' &&
      !this.kv.get('restored')
    )
      return false
    this.checkEncryptionKey()
    return !this.kv.get('restoring')
  }
  importFinished(id: string) {
    if (this.env.PDS_MAINTENANCE_MODE !== 'import' || !id) throw new Error('Import disabled')
    const marker = this.kv.get<{ id: string; revision: string }>('restored')
    return marker?.id === id && marker.revision === this.revision && !this.kv.get('restoring')
  }
  beginImport(id: string) {
    this.initialize()
    if (this.env.PDS_MAINTENANCE_MODE !== 'import' || !/^[a-f0-9]{64}$/.test(id))
      throw new Error('Import disabled')
    if (this.kv.get('restoring') === id) return false
    // The directory stays locked until all other objects have acknowledged
    // completion. A lost acknowledgement can safely resume the same input.
    if (this.role !== 'directory' && this.importFinished(id)) {
      this.kv.put('restoring', id)
      return false
    }
    if (this.kv.get('written') || this.kv.get('restoring'))
      throw new Error('Destination is already in use')
    this.ctx.storage.transactionSync(() => {
      this.kv.put('restoring', id)
      prepareTables(this.sql, this.role)
      this.bump()
    })
    return true
  }
  private checkImport(id: string) {
    if (!id || this.env.PDS_MAINTENANCE_MODE !== 'import' || this.kv.get('restoring') !== id)
      throw new Error('Snapshot mismatch')
  }
  requireImport(id: string) {
    this.checkImport(id)
  }
  restoreBatch(id: string, batch: RestoreBatch) {
    this.checkImport(id)
    return this.ctx.storage.transactionSync(() => restoreRows(this.sql, this.role, batch))
  }
  restoreHigh(id: string, high: number) {
    this.checkImport(id)
    this.ctx.storage.transactionSync(() => restoreSequence(this.sql, this.role, high))
    return statistics(this.sql, this.role)
  }
  finishImport(id: string) {
    this.checkImport(id)
    this.ctx.storage.transactionSync(() => {
      this.kv.put('restored', { id, revision: this.revision })
      this.kv.delete('restoring')
    })
  }
  backupBatch(batch: ReadBatch) {
    this.initialize()
    this.checkBackup()
    if (this.env.PDS_MAINTENANCE_MODE !== 'backup' || this.kv.get('restoring'))
      throw new Error('Backup disabled')
    return readRows(this.sql, this.role, batch)
  }
  private checkBackup() {
    if (this.blobOps.busy) throw new Error('Drain blob operations before backup')
    if (this.role === 'directory') rejectPendingBackup(this.sql)
    if (this.role === 'actor' && this.removal.blocked)
      throw new Error('Drain pending account deletions before backup')
  }
  backupInfo() {
    this.initialize()
    this.checkBackup()
    if (this.env.PDS_MAINTENANCE_MODE !== 'backup' || this.kv.get('restoring'))
      throw new Error('Backup disabled')
    if (
      this.role === 'actor' &&
      (hasSyncerWrites(this.ctx) ||
        this.sql.exec('SELECT 1 FROM pdsflare_pending LIMIT 1').toArray().length)
    ) {
      throw new Error('Drain pending sequencer events and syncer notices before backup')
    }
    return statistics(this.sql, this.role)
  }

  async query(
    statements: Statement[],
    preview = false,
    revision?: string,
    events: RepoSeqInsert[] = [],
    incarnation?: string,
    fences: DirectoryFence[] = [],
  ): Promise<Result | Failure> {
    if (this.role === 'actor' && (this.removal.blocked || this.stale(incarnation))) {
      return {
        error: 'Repo not found',
        code: this.removal.blocked ? 'ACTOR_HIDDEN' : 'ACTOR_STALE',
      }
    }
    this.initialize()
    if (events.length && this.role !== 'actor') throw new Error('Invalid outbox')
    const accepted = this.kv.get<string>('incarnation')
    // Schedule before committing. If scheduling fails, nothing is published
    // or committed. Recheck the optimistic revision after the last await.
    const syncer = !preview && this.role === 'actor' && mayHaveSyncerWrites(statements)
    if ((events.length && !preview) || syncer) await this.armOutbox()
    // R2 has no conditional delete. Finish a pending removal before any
    // transaction can observe old blob links or commit a new reference.
    while (this.blobOps.deleting) await this.blobOps.deleting
    if (this.role === 'actor' && (this.removal.blocked || this.stale(accepted))) {
      return {
        error: 'Repo not found',
        code: this.removal.blocked ? 'ACTOR_HIDDEN' : 'ACTOR_STALE',
      }
    }
    if (this.role === 'directory' && fences.length) {
      for (const fence of fences) {
        if (this.kv.get('removed:' + fence.incarnation))
          return { error: 'Repo not found', code: 'ACTOR_STALE' }
        if (
          statements.some(
            (s) =>
              /^\s*insert into "(?:repo_root|actor)"/i.test(s.sql) && s.args.includes(fence.did),
          ) &&
          this.sql
            .exec('SELECT 1 FROM pdsflare_deletion WHERE incarnation=?', fence.incarnation)
            .toArray().length
        ) {
          return { error: 'Repo not found', code: 'ACTOR_HIDDEN' }
        }
      }
    }
    let notify = false
    if (revision !== undefined && this.revision !== revision) {
      return { error: 'Conflicting database revision', code: 'SQLITE_BUSY_SNAPSHOT' }
    }
    let answer: Result = {
      rows: [],
      revision: this.revision,
      incarnation: accepted,
      mutation: false,
      lastId: 0,
      changes: 0,
      returning: false,
    }
    try {
      const batch = () => {
        let updated = false
        for (const statement of statements) {
          const result = execute(this.sql, statement)
          updated ||= result.mutation
          answer = { ...result, revision: answer.revision, incarnation: answer.incarnation }
        }
        if (events.length) {
          this.sql.exec(
            'insert into pdsflare_pending(token,events) values (?,?)',
            crypto.randomUUID(),
            encode(events.map((e) => ({ ...e }))),
          )
          updated = true
        }
        if (updated && preview) throw uncommitted
        if (updated && syncer) notify = markSyncerWrites(this.ctx, statements)
        if (updated) this.bump()
      }
      if (statements.length === 1 && !events.length && /^\s*select\b/i.test(statements[0].sql))
        batch()
      else this.ctx.storage.transactionSync(batch)
    } catch (err) {
      if (err === uncommitted) return answer
      if (err instanceof Error && /unique constraint failed/i.test(err.message)) {
        return { error: err.message, code: 'SQLITE_CONSTRAINT_UNIQUE' }
      }
      throw err
    }
    if (events.length || notify) {
      try {
        await this.flush()
      } catch {
        this.retryMetric()
        console.warn('Rescheduling event delivery')
      }
    }
    return answer
  }

  async deleteActor() {
    if (this.role !== 'actor') throw new Error('Expected actor')
    // Offline sequencer recovery drops a restored SQL store only. Never
    // use this shortcut to cancel an outstanding R2 purge.
    if (this.removal.blocked) return
    while (this.blobOps.busy) await this.blobOps.busy
    await this.ctx.storage.deleteAlarm()
    await this.ctx.storage.deleteAll()
  }

  async alarm() {
    if (!this.kv.get('schema') || this.role !== 'actor') return
    const hidden = this.removal.hidden
    if (hidden) {
      try {
        await this.removeHidden(hidden.incarnation)
      } catch {
        console.warn('Retrying hidden actor removal')
        await this.ctx.storage.setAlarm(Date.now() + 60000)
      }
      return
    }
    if (this.env.PDS_MAINTENANCE_MODE) {
      if (
        hasSyncerWrites(this.ctx) ||
        this.sql.exec('SELECT 1 FROM pdsflare_pending LIMIT 1').toArray().length
      )
        await this.ctx.storage.setAlarm(Date.now() + 60000)
      return
    }
    try {
      await this.flush()
    } catch {
      this.retryMetric()
      // An outage can last longer than the platform alarm retry window.
      if (this.kv.get('schema')) await this.ctx.storage.setAlarm(Date.now() + 60000)
    }
  }

  private async armOutbox() {
    const deadline = Date.now() + 10000
    const next = await this.ctx.storage.getAlarm()
    if (next === null || next > deadline) await this.ctx.storage.setAlarm(deadline)
  }

  // A prior committed write may be awaiting delivery. Account changes,
  // identity changes and sync messages for this DID cannot overtake it.
  async flushAndAppend(events: RepoSeqInsert[], expected?: string): Promise<number[]> {
    if (this.stale(expected)) return []
    this.initialize()
    const name = this.kv.get<string>('name')
    if (this.role !== 'actor' || events.some((event) => 'actor:' + event.did !== name))
      throw new Error('Actor mismatch')
    const sequencer = this.env.DB.getByName('sequencer')
    const incarnation = this.kv.get<string>('incarnation')!
    // The deletion tombstone can bypass earlier pending records. The
    // sequencer removes their predecessors in the same transaction.
    if (events.some(isDeletion)) return sequencer.append(events, undefined, incarnation)
    if (this.removal.blocked) return []
    if (!this.sql.exec('SELECT 1 FROM pdsflare_pending LIMIT 1').toArray().length)
      return sequencer.append(events, undefined, incarnation)
    await this.armOutbox()
    if (this.removal.blocked || this.stale(incarnation)) return []
    const token = crypto.randomUUID()
    this.sql.exec(
      'insert into pdsflare_pending(token,events) values (?,?)',
      token,
      encode(events.map((e) => ({ ...e }))),
    )
    await this.flush()
    // Concurrent flushes share this token. The sequencer returns the same
    // assigned sequence numbers without appending or broadcasting twice.
    return sequencer.append(events, token, incarnation)
  }

  private async flush() {
    const incarnation = this.kv.get<string>('incarnation')
    if (this.removal.blocked) return
    for (;;) {
      const job = this.sql
        .exec<{
          id: number
          token: string
          events: ArrayBuffer
        }>('select * from pdsflare_pending order by id limit 1')
        .toArray()[0]
      if (!job) break
      const events = decode(new Uint8Array(job.events)) as RepoSeqInsert[]
      await this.env.DB.getByName('sequencer').append(events, job.token, incarnation)
      if (this.removal.blocked || this.stale(incarnation) || !this.kv.get('schema')) return
      this.sql.exec('delete from pdsflare_pending where token=?', job.token)
    }
    if (hasSyncerWrites(this.ctx)) await flushSyncerWrites(this.ctx, this.env)
  }

  retireActor(incarnation: string) {
    if (this.role !== 'sequencer') throw new Error('Expected sequencer')
    this.initialize()
    this.kv.put('removed:' + incarnation, 'erased')
  }

  append(events: RepoSeqInsert[], token?: string, incarnation?: string): number[] {
    this.initialize()
    if (this.role !== 'sequencer') throw new Error('Expected sequencer')
    // A delayed delivery from an erased store must never be appended to a
    // recreated DID, even if its newest account event is now active.
    const removed = incarnation && 'removed:' + incarnation
    if (removed) {
      const state = this.kv.get(removed)
      // Upstream retries replace the tombstone at a new sequence number.
      // Stop even these once the DID can be claimed by another store.
      if (state && !(state === 'hidden' && events.length === 1 && isDeletion(events[0]))) return []
    }
    if (token) {
      const row = this.sql
        .exec<{
          sequences: string
        }>('select sequences from pdsflare_delivered where token=?', token)
        .toArray()[0]
      if (row) return JSON.parse(row.sequences)
      // A delayed actor outbox MUST NOT resurrect a deleted repository.
      // Limit the lookup to this DID. Imported deletion events count too.
      for (const did of new Set(events.map((e) => e.did))) {
        const state = this.sql
          .exec<{
            event: ArrayBuffer
          }>(
            "SELECT event FROM repo_seq WHERE did=? AND eventType='account' AND invalidated=0 ORDER BY seq DESC LIMIT 1",
            did,
          )
          .toArray()[0]
        if (state && decode<{ status?: string }>(new Uint8Array(state.event)).status === 'deleted')
          return []
      }
    }
    const seqs = this.ctx.storage.transactionSync(() => {
      const numbers = events.map((e) => {
        const seq = this.sql
          .exec<{
            seq: number
          }>(
            'insert into repo_seq(did,eventType,event,sequencedAt,invalidated) values(?,?,?,?,?) returning seq',
            e.did,
            e.eventType,
            e.event,
            e.sequencedAt,
            e.invalidated ?? 0,
          )
          .one().seq
        if (isDeletion(e)) {
          this.sql.exec('DELETE FROM repo_seq WHERE did=? AND seq<>?', e.did, seq)
          if (removed) this.kv.put(removed, 'hidden')
        }
        return seq
      })
      if (token)
        this.sql.exec('insert into pdsflare_delivered values(?,?)', token, JSON.stringify(numbers))
      this.bump()
      return numbers
    })
    const sockets = this.ctx.getWebSockets().filter((s) => !s.deserializeAttachment()?.replaying)
    if (sockets.length) {
      const batch = subscriptionBatch(this.ctx, this.env)
      const max = Number(this.env.PDS_MAX_SUBSCRIPTION_BUFFER ?? 500) || Infinity
      sendEvents(sockets, seqs, events, batch, max)
      batch?.flush()
    }
    return seqs
  }

  databaseBytes() {
    return this.sql.databaseSize
  }
  subscriberMetrics() {
    return readSubscriptionMetrics(this.ctx)
  }
  private retryMetric() {
    if (!metricsEnabled(this.env)) return
    this.ctx.waitUntil(
      this.env.METRICS.getByName('pds')
        .observe([
          {
            name: 'pdsflare_delivery_retries_total',
            labels: '',
            value: 1,
            bucket: 0,
          },
        ])
        .catch(() => {}),
    )
  }
  fetch(req: Request) {
    this.initialize()
    if (this.role !== 'sequencer') return new Response(null, { status: 404 })
    return subscribe(this.ctx, req, this.env)
  }
  webSocketClose(socket: WebSocket, code: number, reason: string) {
    if (code !== 1006 && socket.readyState !== WebSocket.CLOSED) socket.close(code, reason)
  }
  webSocketError(socket: WebSocket) {
    socket.close(1011, 'WebSocket error')
  }
}

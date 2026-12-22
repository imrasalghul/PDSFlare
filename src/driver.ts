import { AsyncLocalStorage } from 'node:async_hooks'
import {
  Kysely,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
  type DatabaseConnection,
  type Driver,
  type CompiledQuery,
  type QueryResult,
} from 'kysely'
import { runtime } from './runtime'
import {
  deletionPending,
  expectedActor,
  rememberActor,
  unavailableActor,
} from './storage/incarnation'
import type { Statement, SqlValue } from './database'
import type { RepoSeqInsert } from 'pds-upstream/sequencer/db/schema.js'

interface TransactionContext {
  events: RepoSeqInsert[]
  hooks: (() => Promise<void>)[]
  name: string
}

const active = new AsyncLocalStorage<TransactionContext>()
const deferred = new AsyncLocalStorage<TransactionContext>()

// Only the final, write-only portion of a repo batch may opt in. The caller
// must already have read the root in this transaction, and cannot consume
// generated IDs or row counts. Keep the original statements in order. Any
// later read still previews them, and the same revision guards final commit.
export function deferRepoMutations(fn: () => Promise<void>) {
  const tx = active.getStore()
  if (!tx?.name.startsWith('actor:')) throw new Error('Expected actor transaction')
  return deferred.run(tx, fn)
}

// The native server sequences writes from inside an actor transaction. Attach
// the events to that transaction until its actual SQLite commit succeeds.
export async function withinTransaction<T>(name: string, fn: () => Promise<T>) {
  const tx: TransactionContext = { name, events: [], hooks: [] }
  const value = await active.run(tx, fn)
  for (const hook of tx.hooks) runtime().waitUntil(Promise.resolve().then(hook))
  return value
}

export function afterCommit(fn: () => Promise<void>): void | Promise<void> {
  const tx = active.getStore()
  if (!tx) return fn()
  tx.hooks.push(fn)
}

export async function sequence(events: RepoSeqInsert[]) {
  const current = active.getStore()
  if (current?.name.startsWith('actor:')) {
    current.events.push(...events)
    return []
  }
  if (!events.length) return []
  const [first] = events
  if (events.some((event) => event.did !== first.did))
    throw new Error('A sequencer batch must belong to a single actor')
  return runtime()
    .env.DB.getByName('actor:' + first.did)
    .flushAndAppend(events, expectedActor(first.did))
}

function binding(value: unknown): SqlValue {
  if (typeof value === 'boolean') return Number(value)
  if (typeof value === 'bigint' && Number.isSafeInteger(Number(value))) return Number(value)
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    value instanceof Uint8Array
  )
    return value
  throw new TypeError('Unexpected SQL parameter type')
}

// An upstream transaction may await signing or an R2 operation between queries.
// Never leave SQLite locked across that I/O. Run previews with rollback, then
// atomically apply the mutations iff the revision we first read is still current.
class Connection implements DatabaseConnection {
  constructor(readonly name: string) {}
  private revision?: string
  private writes: Statement[] = []
  private chain: Promise<unknown> = Promise.resolve()
  tx?: TransactionContext

  private async call(statements: Statement[], preview: boolean, events: RepoSeqInsert[] = []) {
    const did = this.name.startsWith('actor:') ? this.name.slice(6) : undefined
    const fences = new Map<string, string>()
    if (this.name === 'directory') {
      for (const statement of statements) {
        if (/^\s*select\b/i.test(statement.sql)) continue
        for (const value of statement.args) {
          if (typeof value !== 'string' || !value.startsWith('did:')) continue
          const incarnation = expectedActor(value)
          if (incarnation) fences.set(value, incarnation)
        }
      }
    }
    const result = await runtime()
      .env.DB.getByName(this.name)
      .query(
        statements,
        preview,
        this.revision,
        events,
        did && expectedActor(did),
        Array.from(fences, ([did, incarnation]) => ({ did, incarnation })),
      )
    if ('error' in result) {
      if (
        result.code === 'ACTOR_HIDDEN' &&
        statements.some((s) => /^\s*insert into pdsflare_actor\b/i.test(s.sql))
      ) {
        throw deletionPending()
      }
      if (result.code === 'ACTOR_HIDDEN' || result.code === 'ACTOR_STALE') throw unavailableActor()
      throw Object.assign(new Error(result.error), { code: result.code })
    }
    if (did) rememberActor(did, result.incarnation)
    if (this.tx) this.revision = result.revision
    return result
  }

  executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
    const enqueue = this.tx && deferred.getStore() === this.tx
    const run = async (): Promise<QueryResult<R>> => {
      const stmt = { sql: query.sql, args: query.parameters.map(binding) }
      if (enqueue) {
        if (
          !this.revision ||
          !/^\s*(?:insert into|delete from|update) "(?:repo_root|repo_block|record|backlink|record_blob|blob)"/i.test(
            stmt.sql,
          ) ||
          /\breturning\b/i.test(stmt.sql)
        ) {
          throw new Error('Unexpected statement in deferred repo batch')
        }
        this.writes.push(stmt)
        return { rows: [] }
      }
      const result = await this.call([...this.writes, stmt], !!this.tx)
      if (this.tx && result.mutation) this.writes.push(stmt)
      const rows = result.rows.map((row) => {
        for (const [key, value] of Object.entries(row)) {
          if (value instanceof ArrayBuffer) row[key] = Buffer.from(value)
        }
        return row
      }) as R[]
      return result.mutation && !result.returning
        ? { rows, numAffectedRows: BigInt(result.changes), insertId: BigInt(result.lastId) }
        : { rows }
    }
    // Queries within one Kysely transaction can be started with Promise.all.
    const next = this.chain.then(run)
    this.chain = next.catch(() => {})
    return next
  }
  async *streamQuery<R>(
    query: CompiledQuery,
    chunkSize: number,
  ): AsyncIterableIterator<QueryResult<R>> {
    if (!/^\s*select\b/i.test(query.sql)) throw new Error('Only SELECT queries may stream')
    let offset = 0
    const limit = Math.max(1, Math.min(chunkSize, 100))
    for (;;) {
      const page = await this.executeQuery<R>({
        ...query,
        sql: 'select * from (' + query.sql + ') limit ? offset ?',
        parameters: [...query.parameters, limit, offset],
      })
      if (page.rows.length) yield page
      if (page.rows.length < limit) return
      offset += page.rows.length
    }
  }
  async commit() {
    await this.chain
    if (this.writes.length || this.tx?.events.length) {
      await this.call(this.writes, false, this.tx?.events)
    }
  }
}

class DurableDriver implements Driver {
  constructor(private readonly name: string) {}
  async init() {}
  async acquireConnection() {
    return new Connection(this.name)
  }
  async beginTransaction(c: Connection) {
    const tx = active.getStore()
    if (!tx || tx.name !== this.name) throw new Error('Missing transaction scope')
    c.tx = tx
  }
  async commitTransaction(c: Connection) {
    await c.commit()
  }
  async rollbackTransaction() {
    /* Only the final commit can persist mutations. */
  }
  async releaseConnection() {}
  async destroy() {}
}

export function openSql<T>(name: string) {
  return new Kysely<T>({
    dialect: {
      createAdapter: () => new SqliteAdapter(),
      createDriver: () => new DurableDriver(name),
      createIntrospector: (db) => new SqliteIntrospector(db),
      createQueryCompiler: () => new SqliteQueryCompiler(),
    },
  })
}

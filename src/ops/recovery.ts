import type { PDS } from '@atproto/pds'
import type { DidString } from '@atproto/syntax'
import { sql } from 'kysely'
import PQueue from 'p-queue'
import { Database } from 'pds-upstream/db/index.js'
import { rebuildRepo } from 'pds-upstream/scripts/rebuild-repo.js'
import { processSeqEvt } from 'pds-upstream/scripts/sequencer-recovery/recoverer.js'
import type { RecoveryDbSchema } from 'pds-upstream/scripts/sequencer-recovery/recovery-db.js'
import { parseRepoSeqRows, type SeqEvt } from 'pds-upstream/sequencer/index.js'
import type { Command, Rotate } from './index'

type RecoveryCommand = Extract<
  Command,
  {
    command: 'rotate-keys-recovery' | 'sequencer-recovery' | 'recovery-repair-repos'
  }
>
type State = Database<RecoveryDbSchema>
type Context = PDS['ctx']

// The upstream recovery.sqlite tables live alongside the sequencer. Keep a
// per-DID repair cursor so a restart won't keep rebuilding the repo instead
// of applying its remaining events.
async function initialize({ db }: State) {
  await sql`CREATE TABLE IF NOT EXISTS new_account (
    did TEXT PRIMARY KEY, published INTEGER NOT NULL
  )`.execute(db)
  await sql`CREATE TABLE IF NOT EXISTS failed (
    did TEXT PRIMARY KEY, error TEXT, fixed INTEGER NOT NULL
  )`.execute(db)
  await sql`CREATE TABLE IF NOT EXISTS pdsflare_repair (
    did TEXT PRIMARY KEY, cursor INTEGER NOT NULL
  )`.execute(db)
}

// Only account and commit events affect recovery. Bound each RPC by event
// bytes as well as row count. One unusually large event gets its own page.
async function page(ctx: Context, cursor: number, did?: DidString) {
  let query = ctx.sequencer.db.db
    .selectFrom('repo_seq')
    .where('seq', '>', cursor)
    .where('eventType', 'in', ['append', 'account'])
    .orderBy('seq', 'asc')
  query = did ? query.where('did', '=', did) : query.where('invalidated', '=', 0)
  const lengths = await query
    .select(['seq', sql<number>`length(event)`.as('bytes')])
    .limit(25)
    .execute()
  let bytes = 0
  let last = cursor
  for (const row of lengths) {
    if (bytes && bytes + row.bytes > 4 * 1024 * 1024) break
    bytes += row.bytes
    last = row.seq
  }
  const rows = last === cursor ? [] : await query.where('seq', '<=', last).selectAll().execute()
  return { events: parseRepoSeqRows(rows), last }
}

async function replay(ctx: Context, recoveryDb: State, cursor: number, concurrency: number) {
  const { events, last } = await page(ctx, cursor)
  const grouped = new Map<DidString, SeqEvt[]>()
  for (const evt of events) {
    const did = evt.type === 'commit' ? evt.evt.repo : evt.evt.did
    if (!grouped.has(did)) grouped.set(did, [])
    grouped.get(did)!.push(evt)
  }
  const queue = new PQueue({ concurrency })
  const failed: { did: DidString; stage: string }[] = []
  // Preserve sequence order per DID. Wait for every task before reporting
  // a completed cursor, even when recording a failure itself fails.
  const tasks = Array.from(grouped, ([did, group]) =>
    queue.add(async () => {
      const existing = await recoveryDb.db
        .selectFrom('failed')
        .select('did')
        .where('did', '=', did)
        .where('fixed', '=', 0)
        .executeTakeFirst()
      if (existing) {
        failed.push({ did, stage: 'awaiting repair' })
        return
      }
      for (const event of group) {
        try {
          await processSeqEvt({ ...ctx, recoveryDb }, event)
        } catch {
          const error = `failed at sequence ${event.seq}`
          await recoveryDb.db
            .insertInto('failed')
            .values({ did, error, fixed: 0 })
            .onConflict((oc) => oc.column('did').doUpdateSet({ error, fixed: 0 }))
            .execute()
          failed.push({ did, stage: error })
          return
        }
      }
    }),
  )
  const results = await Promise.allSettled(tasks)
  const failure = results.find((result) => result.status === 'rejected')
  if (failure) throw failure.reason
  return { cursor: last, done: !events.length, failed }
}

async function repair(ctx: Context, recoveryDb: State) {
  const { db } = recoveryDb
  const row = await db
    .selectFrom('failed')
    .select('did')
    .where('fixed', '=', 0)
    .orderBy('did')
    .executeTakeFirst()
  if (!row) return { done: true }
  const { did } = row
  const { rows } = await sql<{
    cursor: number
  }>`SELECT cursor FROM pdsflare_repair WHERE did = ${did}`.execute(db)
  if (!rows.length) {
    await rebuildRepo(ctx, did, false)
    await sql`INSERT INTO pdsflare_repair (did, cursor) VALUES (${did}, 0)`.execute(db)
  }
  const { events, last } = await page(ctx, rows[0]?.cursor ?? 0, did)
  for (const event of events) await processSeqEvt({ ...ctx, recoveryDb }, event)
  if (events.length) {
    await sql`UPDATE pdsflare_repair SET cursor = ${last} WHERE did = ${did}`.execute(db)
    return { did, cursor: last, done: false }
  }
  await recoveryDb.transaction(async (tx) => {
    await tx.db
      .updateTable('failed')
      .set({ fixed: 1, error: null })
      .where('did', '=', did)
      .execute()
    await sql`DELETE FROM pdsflare_repair WHERE did = ${did}`.execute(tx.db)
  })
  return { completed: [did], done: false }
}

export async function recover(pds: PDS, args: RecoveryCommand, rotate: Rotate) {
  await using state = Database.sqlite<RecoveryDbSchema>('sequencer')
  await initialize(state)
  if (args.command === 'sequencer-recovery')
    return await replay(pds.ctx, state, args.cursor, args.concurrency)
  if (args.command === 'recovery-repair-repos') return await repair(pds.ctx, state)
  let query = state.db.selectFrom('new_account').select('did').where('published', '=', 0)
  if (args.after) query = query.where('did', '>', args.after)
  const rows = await query.orderBy('did').limit(25).execute()
  if (!rows.length) return { done: true }
  const result = await rotate(
    pds,
    rows.map((row) => row.did),
    args.concurrency,
  )
  if (result.completed.length) {
    await state.db
      .updateTable('new_account')
      .set({ published: 1 })
      .where('did', 'in', result.completed)
      .execute()
  }
  return { ...result, after: rows.at(-1)?.did, done: false }
}

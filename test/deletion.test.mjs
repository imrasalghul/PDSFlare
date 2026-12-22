import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { decode } from '@atproto/lex-cbor'
import { parseCid } from '@atproto/lex-data'
import { ok, plcFixture, rpc, signup } from './client.mjs'
import { native } from './native.mjs'
import { testBindings, worker } from './worker.mjs'

// Faults are installed in a test-only copy of the bundle. The public
// Worker has no RPC for setting the time, inducing faults or dropping data.
function instrument(Database) {
  const failures = new WeakMap()
  const query = Database.prototype.query
  const append = Database.prototype.append
  const paused = new WeakMap()
  Database.prototype.append = function (...args) {
    if (failures.get(this) === 'sequence') {
      failures.delete(this)
      throw new Error('Sequencer temporarily unavailable')
    }
    return append.call(this, ...args)
  }
  Database.prototype.query = async function (statements, preview, ...args) {
    const { sql, args: params } = statements[0] ?? {}
    const storage = this.ctx.storage
    const kv = storage.kv
    switch (sql) {
      case 'test:fault':
        failures.set(this, params[0])
        return
      case 'test:age':
        kv.put('hidden', { ...kv.get('hidden'), hiddenAt: Date.now() - 660000 })
        return
      case 'test:old':
        kv.put('changedAt', 1)
        return
      case 'test:legacy':
        kv.delete('incarnation')
        kv.delete('changedAt')
        kv.delete('deletionIndex')
        if (kv.get('name') === 'directory') storage.sql.exec('DROP TABLE pdsflare_deletion')
        return
      case 'test:alarm':
        await storage.deleteAlarm()
        await this.alarm()
        return storage.getAlarm()
      case 'test:cancel':
        return storage.deleteAlarm()
      case 'test:scheduled':
        return storage.getAlarm()
      case 'test:pause-sync':
        paused.set(this, Promise.withResolvers())
        return
      case 'test:queue-notice':
        storage.sql.exec(`CREATE TABLE pdsflare_syncer_outbox (
          id INTEGER PRIMARY KEY AUTOINCREMENT, space TEXT, endpoint TEXT, token TEXT,
          noticeJson TEXT, createdAt INTEGER, deleted INTEGER)`)
        storage.sql.exec(
          `INSERT INTO pdsflare_syncer_outbox VALUES
          (1,'test','https://example.com',?,'{}',?,0)`,
          params[0],
          Date.now() + 100000,
        )
        kv.put('syncerPending', true)
        return
      case 'test:pause-upload': {
        const operations = this.blobOps
        const run = operations.run
        const held = Promise.withResolvers()
        paused.set(this, held)
        operations.run = function (ctx, bucket, did, op, bump) {
          if (op.kind !== 'stage') return run.call(this, ctx, bucket, did, op, bump)
          this.run = run
          const proxy = new Proxy(bucket, {
            get(target, prop) {
              if (prop === 'put')
                return async (...args) => {
                  held.waiting = true
                  await held.promise
                  return target.put(...args)
                }
              return Reflect.get(target, prop).bind(target)
            },
          })
          return run.call(this, ctx, proxy, did, op, bump)
        }
        return
      }
      case 'test:waiting':
        return paused.get(this)?.waiting
      case 'test:resume':
        return paused.get(this).resolve()
      case 'test:fail-r2': {
        const operations = this.blobOps
        const run = operations.run
        operations.run = function (ctx, bucket, did, op, bump) {
          if (op.kind !== 'purge') return run.call(this, ctx, bucket, did, op, bump)
          this.run = run
          const proxy = new Proxy(bucket, {
            get(target, prop) {
              if (prop === 'delete')
                return async () => {
                  throw new Error('R2 offline')
                }
              return Reflect.get(target, prop).bind(target)
            },
          })
          return run.call(this, ctx, proxy, did, op, bump)
        }
        return
      }
    }
    if (
      failures.get(this) === 'directory' &&
      !preview &&
      statements.some((s) => /delete from "actor"/i.test(s.sql))
    ) {
      failures.delete(this)
      throw new Error('Directory temporarily unavailable')
    }
    if (paused.has(this) && /INSERT INTO space_syncer_notification_retry/i.test(sql)) {
      const result = await query.call(this, statements, preview, ...args)
      const hold = paused.get(this)
      hold.waiting = true
      await hold.promise
      return result
    }
    return query.call(this, statements, preview, ...args)
  }
}

const adminDelete = (server, bindings, did) =>
  rpc(server, 'com.atproto.admin.deleteAccount', {
    admin: bindings.PDS_ADMIN_PASSWORD,
    body: { did },
  })
const query = (db, sql, ...args) => db.query([{ sql, args }])

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'pdsflare-deletion-'))
  const source = await readFile('dist/worker.mjs', 'utf8')
  const name = /([A-Za-z0-9_$]+) as PdsDatabase\b/.exec(source)?.[1] ?? 'PdsDatabase'
  const script = source + '\n;(' + instrument.toString() + ')(' + name + ')'
  const bindings = testBindings({
    PDS_SPACES_MIGRATION: 'disabled',
    PDS_LOCAL_DIAGNOSTICS: 'false',
  })
  const plc = plcFixture()
  let mf
  t.after(async () => {
    await mf?.dispose()
    await rm(root, { recursive: true, force: true })
  })
  const open = async (overrides = {}) => {
    await mf?.dispose()
    mf = worker(
      { ...bindings, ...overrides },
      {
        script,
        scriptPath: undefined,
        resourcePersistencePath: root,
        outboundService: plc.outboundService,
      },
    )
    const namespace = await mf.getDurableObjectNamespace('DB')
    const actor = (did) => namespace.getByName('actor:' + did)
    const seq = namespace.getByName('sequencer')
    const directory = namespace.getByName('directory')
    const bucket = await mf.getR2Bucket('BLOBS')
    const events = async (did) =>
      (await query(seq, 'SELECT seq, eventType, event FROM repo_seq WHERE did=? ORDER BY seq', did))
        .rows
    return {
      mf,
      actor,
      directory,
      bucket,
      seq,
      events,
      remove: (did) => adminDelete(mf, bindings, did),
    }
  }
  return { open, bindings, plc, root }
}

async function media(server, { did, accessJwt: token }) {
  const upload = (value) =>
    ok(rpc(server, 'com.atproto.repo.uploadBlob', { token, body: Buffer.from(value) }))
  const { blob } = await upload('original bytes')
  const collection = 'com.example.media'
  await ok(
    rpc(server, 'com.atproto.repo.createRecord', {
      token,
      body: {
        repo: did,
        collection,
        rkey: 'a',
        validate: false,
        record: { $type: collection, blob },
      },
    }),
  )
  await upload('pending upload')
  return blob.ref.$link
}

test('native 0.7.3 and Worker hide the account, retain bytes until removal and ignore an unknown DID', async (t) => {
  const { open, bindings, root, plc } = await fixture(t)
  await mkdir(join(root, 'native'))
  const local = await native(join(root, 'native'), bindings, plc)
  t.after(() => local.dispose())
  const next = await open()
  for (const target of [local, next.mf]) {
    const ctx = target === local ? local.pds.ctx : null
    const deleting = (did) =>
      ctx
        ? ctx.actorStore.isDeleting(did)
        : next
            .actor(did)
            .actorState()
            .then((state) => state.deleting)
    const events = (did) =>
      ctx
        ? ctx.sequencer.db.db.selectFrom('repo_seq').selectAll().where('did', '=', did).execute()
        : next.events(did)
    const unknown = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa'
    await ok(adminDelete(target, bindings, unknown))
    assert.deepEqual(await events(unknown), [])
    assert.equal(await deleting(unknown), false)
    const user = await signup(target, bindings)
    const { did } = user
    const cid = await media(target, user)
    const exists = async () =>
      ctx
        ? await ctx.blobstore(did).hasStored(parseCid(cid))
        : !!(await next.bucket.head('blocks/' + did + '/' + cid))
    await ok(adminDelete(target, bindings, did))
    const [first] = await events(did)
    await ok(adminDelete(target, bindings, did))
    const missing = await rpc(target, 'com.atproto.sync.getRepoStatus', { params: { did } })
    assert.equal((await missing.json()).error, 'RepoNotFound')
    assert(await deleting(did))
    assert(await exists())
    const rows = await events(did)
    assert.equal(rows.length, 1)
    assert(rows[0].seq > first.seq)
    assert.equal(rows[0].eventType, 'account')
    assert.equal(decode(new Uint8Array(rows[0].event)).status, 'deleted')
    if (ctx) await ctx.accountDeleter.processAll()
    else {
      const actor = next.actor(did)
      const marker = await actor.actorState()
      assert.equal(marker.exists, false)
      assert.equal((await query(actor, 'SELECT id FROM pdsflare_actor')).code, 'ACTOR_HIDDEN')
      assert(await query(actor, 'test:alarm'))
      assert(await exists())
      await actor.removeHidden(marker.incarnation, true)
    }
    assert.equal(await deleting(did), false)
    assert.equal(await exists(), false)
  }
})

for (const fault of ['sequence', 'directory']) {
  test('failure in ' + fault + ' preserves a hidden account until a deletion retry', async (t) => {
    const { open, bindings } = await fixture(t)
    const first = await open()
    const user = await signup(first.mf, bindings)
    const { did } = user
    const cid = await media(first.mf, user)
    await query(fault === 'sequence' ? first.seq : first.directory, 'test:fault', fault)
    const failed = await first.remove(did)
    assert.equal(failed.status, 500, await failed.text())
    const after = await open()
    const actor = after.actor(did)
    const marker = await actor.actorState()
    assert(marker.deleting)
    assert(await query(actor, 'test:scheduled'))
    assert.equal(
      (await query(after.directory, 'SELECT did FROM actor WHERE did=?', did)).rows.length,
      1,
    )
    assert.equal(await actor.removeHidden(marker.incarnation, true), false)
    assert(await after.bucket.head('blocks/' + did + '/' + cid))
    await ok(after.remove(did))
    assert.equal((await after.events(did)).length, 1)
    assert.equal(
      (await query(after.directory, 'SELECT did FROM actor WHERE did=?', did)).rows.length,
      0,
    )
    assert(await actor.removeHidden(marker.incarnation, true))
    assert.equal(await after.bucket.head('blocks/' + did + '/' + cid), null)
    assert.deepEqual(await after.directory.listDeletions(), [])
  })
}

test('an R2 outage survives restart and backup mode, then cron repairs a lost actor alarm', async (t) => {
  const { open, bindings } = await fixture(t)
  const first = await open()
  const user = await signup(first.mf, bindings)
  const { did } = user
  const cid = await media(first.mf, user)
  const original = 'blocks/' + did + '/' + cid
  const other = 'blocks/did:example:unrelated/' + cid
  await first.bucket.put(other, Buffer.from('other bytes'))
  await first.bucket.put('quarantine/' + did + '/' + cid, Buffer.from('original bytes'))
  await ok(first.remove(did))
  const actor = first.actor(did)
  await query(actor, 'test:age')
  await query(actor, 'test:fail-r2')
  assert(await query(actor, 'test:alarm'))
  assert((await actor.actorState()).deleting)
  assert(await first.bucket.head(original))
  const backup = await open({ PDS_MAINTENANCE_MODE: 'backup' })
  await assert.rejects(backup.directory.backupInfo(), /Drain pending account deletions/)
  const hidden = backup.actor(did)
  assert(await query(hidden, 'test:alarm'))
  assert(await backup.bucket.head(original))
  await query(hidden, 'test:cancel')
  const live = await open()
  const scheduled = await (await live.mf.getWorker()).scheduled({ cron: '* * * * *' })
  assert.equal(scheduled.outcome, 'ok')
  const jobs = await live.mf.getDurableObjectNamespace('JOBS')
  await jobs.getByName('deletions').ensure(0)
  for (let i = 0; i < 100 && (await live.directory.listDeletions()).length; i++) await delay(50)
  assert.deepEqual(await live.directory.listDeletions(), [])
  for (const area of ['tmp', 'blocks', 'quarantine']) {
    assert.equal((await live.bucket.list({ prefix: area + '/' + did + '/' })).objects.length, 0)
  }
  assert(await live.bucket.head(other))
  assert.equal((await live.actor(did).actorState()).exists, false)
})

test('legacy actors upgrade on access and a stale operation cannot touch a newly created store', async (t) => {
  const { open, bindings } = await fixture(t)
  const { mf, actor, directory, seq, remove, events, bucket } = await open()
  const user = await signup(mf, bindings)
  const { did } = user
  const db = actor(did)
  const lxm = 'com.atproto.server.createAccount'
  const { did: aud } = await ok(rpc(mf, 'com.atproto.server.describeServer'))
  const service = async () =>
    (
      await ok(
        rpc(mf, 'com.atproto.server.getServiceAuth', {
          token: user.accessJwt,
          params: { aud, lxm },
        }),
      )
    ).token
  const first = await service(),
    second = await service()
  const { code: inviteCode } = await ok(
    rpc(mf, 'com.atproto.server.createInviteCode', {
      admin: bindings.PDS_ADMIN_PASSWORD,
      body: { useCount: 1 },
    }),
  )
  const recreate = (token) =>
    rpc(mf, lxm, {
      token,
      body: {
        did,
        handle: user.handle,
        email: 'again@example.com',
        password: randomUUID(),
        inviteCode,
      },
    })
  await query(db, 'test:legacy')
  await query(directory, 'test:legacy')
  const before = await query(db, 'SELECT id FROM pdsflare_actor')
  assert(before.incarnation)
  const commit = (await events(did)).find((row) => row.eventType === 'append')
  await ok(remove(did))
  const [tombstone] = await events(did)
  assert.equal((await directory.listDeletions())[0].incarnation, before.incarnation)
  const denied = await recreate(first)
  assert.equal((await denied.json()).error, 'AccountDeletionPending')
  assert(await db.removeHidden(before.incarnation, true))
  // Recreate the same DID using the standard authenticated transfer flow.
  assert.equal((await ok(recreate(second))).did, did)
  const created = await db.actorState()
  assert.notEqual(created.incarnation, before.incarnation)
  const statement = { sql: 'DELETE FROM pdsflare_actor', args: [] }
  for (const revision of [before.revision, undefined]) {
    const old = await db.query([statement], false, revision, [], before.incarnation)
    assert.equal(old.code, 'ACTOR_STALE')
  }
  const pending = 'tmp/' + did + '/pending'
  await assert.rejects(
    db.blobOperation(
      { kind: 'stage', name: 'pending', bytes: Uint8Array.of(9) },
      before.incarnation,
    ),
    /Repo not found/,
  )
  assert.equal(await bucket.head(pending), null)
  assert.equal(await actor(did).removeHidden(before.incarnation, true), false)
  assert.equal((await query(actor(did), 'SELECT id FROM pdsflare_actor')).rows.length, 1)
  const stale = {
    ...commit,
    did,
    event: new Uint8Array(commit.event),
    sequencedAt: new Date().toISOString(),
    invalidated: 0,
  }
  assert.deepEqual(await seq.append([stale], randomUUID(), before.incarnation), [])
  const delayedDelete = {
    ...stale,
    eventType: tombstone.eventType,
    event: new Uint8Array(tombstone.event),
  }
  assert.deepEqual(await seq.append([delayedDelete], undefined, before.incarnation), [])
  assert.equal((await events(did))[0].seq, tombstone.seq)
  assert.equal((await events(did)).length, 1)
})

test('a late upload drains before the purge and cannot publish stale metadata', async (t) => {
  const { open, bindings } = await fixture(t)
  const { mf, actor, bucket, remove } = await open()
  const { did, accessJwt: token } = await signup(mf, bindings)
  const db = actor(did)
  await query(db, 'test:pause-upload')
  const upload = rpc(mf, 'com.atproto.repo.uploadBlob', { token, body: Buffer.from('late upload') })
  let cleanup
  try {
    for (let i = 0; i < 100 && !(await query(db, 'test:waiting')); i++) await delay(10)
    assert(await query(db, 'test:waiting'))
    await ok(remove(did))
    const hidden = await db.actorState()
    assert.equal(hidden.deleting, true)
    cleanup = db.removeHidden(hidden.incarnation, true)
    // The first removal owns this actor's claim until the upload drains.
    assert.equal(await db.removeHidden(hidden.incarnation, true), false)
  } finally {
    await query(db, 'test:resume')
  }
  assert(await cleanup)
  const result = await upload
  assert.equal((await result.json()).error, 'NotFound')
  assert.equal((await bucket.list({ prefix: 'tmp/' + did + '/' })).objects.length, 0)
  assert.equal((await db.actorState()).exists, false)
})

test('a recent unregistered store is protected but an abandoned store can be deleted', async (t) => {
  const { open, bindings } = await fixture(t)
  const { mf, actor, remove, directory, events } = await open()
  const { did } = await signup(mf, bindings)
  const db = actor(did)
  // Model the window after the actor DB was initialized but before the
  // corresponding directory transaction completed.
  for (const table of ['repo_root', 'account', 'actor'])
    await query(directory, 'DELETE FROM ' + table + ' WHERE did=?', did)
  const count = (await events(did)).length
  await ok(remove(did))
  assert.equal((await events(did)).length, count)
  assert((await db.actorState()).exists)
  await query(db, 'test:old')
  await ok(remove(did))
  const hidden = await db.actorState()
  assert(hidden.deleting)
  assert.equal((await events(did)).length, 1)
  assert(await db.removeHidden(hidden.incarnation, true))
})

test('an unreadable actor reports an error but deletion still finishes', async (t) => {
  const { open, bindings } = await fixture(t)
  const { mf, actor, remove } = await open()
  const { did } = await signup(mf, bindings)
  const db = actor(did)
  await query(db, 'DROP TABLE kysely_migration')
  assert((await db.actorState()).unreadable)
  const denied = await rpc(mf, 'com.atproto.sync.getLatestCommit', { params: { did } })
  assert.equal(denied.status, 500)
  assert.equal((await denied.json()).error, 'InternalServerError')
  await ok(remove(did))
  const hidden = await db.actorState()
  assert(hidden.deleting)
  assert(await db.removeHidden(hidden.incarnation, true))
  assert.equal((await db.actorState()).exists, false)
})

test('a late sync acknowledgement cannot remove the first notice in a replacement store', async (t) => {
  const { open, bindings } = await fixture(t)
  const { mf, actor, remove, directory } = await open()
  const { did } = await signup(mf, bindings)
  const db = actor(did)
  const before = await db.actorState()
  await query(directory, 'test:pause-sync')
  await query(db, 'test:queue-notice', 'old')
  const flushing = query(db, 'test:alarm')
  try {
    for (let i = 0; i < 100 && !(await query(directory, 'test:waiting')); i++) await delay(10)
    assert(await query(directory, 'test:waiting'))
    await ok(remove(did))
    assert(await db.removeHidden(before.incarnation, true))
    const replacement = await query(db, 'SELECT 1')
    assert.notEqual(replacement.incarnation, before.incarnation)
    await query(db, 'test:queue-notice', 'new')
    const stale = await directory.query(
      [{ sql: 'DELETE FROM actor WHERE did=?', args: [did] }],
      false,
      undefined,
      [],
      undefined,
      [{ did, incarnation: before.incarnation }],
    )
    assert.equal(stale.code, 'ACTOR_STALE')
  } finally {
    await query(directory, 'test:resume')
  }
  await flushing
  assert.deepEqual((await query(db, 'SELECT token FROM pdsflare_syncer_outbox')).rows, [
    { token: 'new' },
  ])
})

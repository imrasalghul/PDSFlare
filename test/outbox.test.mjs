import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { decode } from '@atproto/lex-cbor'
import { ok, plcFixture, rpc, signup } from './client.mjs'
import { testBindings, worker } from './worker.mjs'

// Inject faults into this test's in-memory workerd bundle only. Keep real
// SQLite, actor transactions, sequencer RPCs and alarm handlers in the path.
function instrument(Database) {
  const append = Database.prototype.append
  const query = Database.prototype.query
  const failures = new WeakMap()
  Database.prototype.append = function (events, token) {
    const fault = token && failures.get(this)?.shift()
    if (fault === 'before') throw new Error('Sequencer unavailable')
    const result = append.call(this, events, token)
    if (fault === 'after') throw new Error('Lost sequencer acknowledgement')
    return result
  }
  Database.prototype.query = async function (statements, ...args) {
    const command = statements[0]
    switch (command?.sql) {
      case 'test:delivery':
        failures.set(this, command.args)
        return
      case 'test:reject-alarm': {
        const storage = this.ctx.storage
        const schedule = storage.setAlarm
        storage.setAlarm = async () => {
          storage.setAlarm = schedule
          throw new Error('Alarm scheduling failed')
        }
        return
      }
      case 'test:run-alarm':
        // The runtime consumes an alarm before invoking its handler.
        await this.ctx.storage.deleteAlarm()
        await this.alarm()
        return this.ctx.storage.getAlarm()
      case 'test:scheduled':
        return this.ctx.storage.getAlarm()
    }
    return query.call(this, statements, ...args)
  }
}

async function fixture(t) {
  const source = await readFile('dist/worker.mjs', 'utf8')
  const name = /([A-Za-z0-9_$]+) as PdsDatabase\b/.exec(source)?.[1] ?? 'PdsDatabase'
  const bindings = testBindings()
  const mf = worker(bindings, {
    script: source + '\n;(' + instrument.toString() + ')(' + name + ')',
    scriptPath: undefined,
    outboundService: plcFixture().outboundService,
  })
  t.after(() => mf.dispose())
  const { did, accessJwt: token } = await signup(mf, bindings)
  const db = await mf.getDurableObjectNamespace('DB')
  const control =
    (name) =>
    (sql, ...args) =>
      db.getByName(name).query([{ sql, args }])
  const actor = control('actor:' + did)
  const seq = control('sequencer')
  const latest = () => ok(rpc(mf, 'com.atproto.sync.getLatestCommit', { params: { did } }))
  const {
    rows: [initial],
  } = await seq('SELECT max(seq) AS head FROM repo_seq')
  const events = async () => {
    const result = await seq(
      'SELECT seq,eventType,event FROM repo_seq WHERE did=? AND seq>? ORDER BY seq',
      did,
      initial.head,
    )
    return result.rows.map((row) => ({
      type: row.eventType,
      body: decode(new Uint8Array(row.event)),
    }))
  }
  const counts = async () =>
    (
      await actor(
        'SELECT (SELECT count(*) FROM record) AS records, (SELECT count(*) FROM pdsflare_pending) AS pending',
      )
    ).rows[0]
  const collection = 'com.example.outbox'
  const write = (rkey = 'one') =>
    rpc(mf, 'com.atproto.repo.createRecord', {
      token,
      body: {
        repo: did,
        collection,
        rkey,
        validate: false,
        record: { $type: collection, text: rkey },
      },
    })
  const deactivate = () => rpc(mf, 'com.atproto.server.deactivateAccount', { token, body: {} })
  return { actor, seq, latest, events, counts, write, deactivate }
}

test('an account event cannot overtake an earlier record during sequencer recovery', async (t) => {
  const { actor, seq, events, counts, write, deactivate } = await fixture(t)
  await seq('test:delivery', 'before')
  const result = await ok(write())
  assert.deepEqual(await counts(), { records: 1, pending: 1 })
  assert.deepEqual(await events(), [])
  assert(await actor('test:scheduled'))
  await ok(deactivate())
  await actor('test:run-alarm')
  const delivered = await events()
  assert.deepEqual(
    delivered.map((e) => e.type),
    ['append', 'account'],
  )
  assert.equal(delivered[0].body.commit.toString(), result.commit.cid)
  assert.equal(delivered[1].body.status, 'deactivated')
  assert.deepEqual(await counts(), { records: 1, pending: 0 })
})

test('a scheduling failure leaves the original root and no undeliverable write', async (t) => {
  const { actor, latest, events, counts, write } = await fixture(t)
  const original = await latest()
  await actor('test:reject-alarm')
  const failed = await write()
  assert.equal(failed.status, 500, await failed.text())
  assert.deepEqual(await latest(), original)
  assert.deepEqual(await counts(), { records: 0, pending: 0 })
  assert.deepEqual(await events(), [])
  const retry = await ok(write())
  assert.deepEqual(await latest(), retry.commit)
  assert.deepEqual(
    (await events()).map((e) => e.type),
    ['append'],
  )
})

test('repeated outages and a lost acknowledgement deliver each committed write exactly once', async (t) => {
  const { actor, seq, events, counts, write } = await fixture(t)
  await seq('test:delivery', 'before', 'before', 'before', 'after')
  const first = await ok(write())
  const second = await ok(write('two'))
  assert.deepEqual(await counts(), { records: 2, pending: 2 })
  assert(await actor('test:run-alarm'))
  assert.deepEqual(await events(), [])
  assert(await actor('test:run-alarm'))
  assert.deepEqual(await counts(), { records: 2, pending: 2 })
  const partial = await events()
  assert.equal(partial.length, 1)
  assert.equal(partial[0].body.commit.toString(), first.commit.cid)
  await actor('test:run-alarm')
  assert.deepEqual(await counts(), { records: 2, pending: 0 })
  assert.deepEqual(
    (await events()).map((e) => e.body.commit.toString()),
    [first.commit.cid, second.commit.cid],
  )
})

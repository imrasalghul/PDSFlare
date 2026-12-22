import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { spaceHostAud } from '@atproto/space'
import { verifyJwt } from '@atproto/xrpc-server'
import { ok, plcFixture, rpc, signup } from './client.mjs'
import { testBindings, worker } from './worker.mjs'

async function eventually(check, message, timeout = 6000) {
  const until = Date.now() + timeout
  do {
    if (await check()) return
    await delay(40)
  } while (Date.now() < until)
  assert.fail(message)
}

async function fixture(t, custom) {
  const root = await mkdtemp(join(tmpdir(), 'pds-jobs-'))
  const bindings = testBindings({
    PDS_SPACES_MIGRATION_PUBLISH_INTERVAL_MS: '25',
  })
  const plc = plcFixture()
  let mf
  t.after(async () => {
    await mf?.dispose()
    await rm(root, { recursive: true, force: true })
  })
  const open = async (overrides) => {
    await mf?.dispose()
    mf = worker(
      { ...bindings, ...overrides },
      {
        resourcePersistencePath: root,
        outboundService: custom ? (req) => custom(req, plc) : plc.outboundService,
      },
    )
    const db = (await mf.getDurableObjectNamespace('DB')).getByName('directory')
    const jobs = await mf.getDurableObjectNamespace('JOBS')
    const sql = async (statement, ...args) => {
      const result = await db.query([{ sql: statement, args }])
      assert.ok(!result.error, result.error)
      return result.rows
    }
    return {
      mf,
      db,
      sql,
      jobs,
      health: async () => (await ok(rpc(mf, '_health'))).spacesMigration,
    }
  }
  return { open, bindings, plc }
}

// Simulate an account imported from before the Spaces migration. Reset the
// matching one-account summary so that the upstream stats checks remain active.
async function unseededAccount(open, bindings) {
  const { mf, sql, health } = await open({ PDS_SPACES_MIGRATION: 'disabled' })
  const { did } = await signup(mf, bindings)
  assert.equal((await health()).publisher, 'disabled')
  await sql('UPDATE actor SET kemKeyState = NULL WHERE did = ?', did)
  await sql('UPDATE spaces_migration_stats SET total = 0, keysPublished = 0, storesMigrated = 0')
  return did
}

test('cron defaults to zero distribution jitter and publishes missing keys on imported actors', async (t) => {
  const { open, bindings, plc } = await fixture(t)
  const did = await unseededAccount(open, bindings)
  delete plc.docs.get(did).verificationMethods.atproto_kem
  const { mf, sql, health } = await open()
  const scheduled = await (await mf.getWorker()).scheduled({ cron: '* * * * *' })
  assert.equal(scheduled.outcome, 'ok')
  await eventually(async () => {
    const [actor] = await sql('SELECT kemKeyState FROM actor WHERE did = ?', did)
    return actor.kemKeyState === 'published'
  }, 'publisher did not settle the account')
  await eventually(async () => (await health()).publisher === 'idle', 'publisher never idled')
  const status = await health()
  assert.equal(status.total, 1)
  assert.equal(status.storesMigrated, 1)
  assert.equal(status.keysPublished, 1)
  assert.equal(status.failing, 0)
  assert.match(plc.docs.get(did).verificationMethods.atproto_kem, /^did:key:/)
  assert.equal((await sql('SELECT * FROM spaces_migration')).length, 0)
  const complete = await open({ PDS_SPACES_MIGRATION: 'complete' })
  assert.deepEqual(await complete.health(), { publisher: 'complete' })
})

test('a PLC 429 persists publisher backoff across eviction and early wakeups', async (t) => {
  let attempts = 0
  const { open, bindings } = await fixture(t, async (req, plc) => {
    if (req.url.endsWith('/log/last')) {
      attempts++
      return Response.json({ message: 'Slow down' }, { status: 429 })
    }
    return plc.outboundService(req)
  })
  await unseededAccount(open, bindings)
  const first = await open()
  await eventually(
    async () => (await first.health()).publisher === 'backoff',
    'PLC did not pause publisher',
  )
  assert.equal(attempts, 1)
  const next = await open()
  const job = next.jobs.getByName('publisher')
  await job.ensure(0)
  await delay(200)
  assert.equal((await next.health()).publisher, 'backoff')
  assert.equal(attempts, 1)
  const [row] = await next.sql('SELECT attempts, leaseOwner FROM spaces_migration')
  assert.equal(row.attempts, 0)
  assert.equal(row.leaseOwner, null)
})

test('space retry alarm respects leases, drains multiple batches and signs remote delivery', async (t) => {
  const received = []
  const host = 'did:web:space.fixture.org'
  const aud = spaceHostAud(host)
  const { open, bindings, plc } = await fixture(t, async (req, plc) => {
    const url = new URL(req.url)
    if (url.hostname === 'plc.test') return plc.outboundService(req)
    if (url.hostname === 'space.fixture.org') {
      return Response.json({
        id: host,
        service: [
          {
            id: '#' + aud.split('#')[1],
            type: 'AtprotoPersonalDataServer',
            serviceEndpoint: 'https://endpoint.fixture.org',
          },
        ],
      })
    }
    assert.equal(url.href, 'https://endpoint.fixture.org/xrpc/com.atproto.space.notifyRepoUpdate')
    received.push({ data: await req.json(), jwt: req.headers.get('authorization').slice(7) })
    return new Response(null, { status: 200 })
  })
  const { mf, sql, jobs } = await open()
  const { did } = await signup(mf, bindings)
  const space = 'at:space/' + host + '/org.fixture.group/demo'
  const now = Date.now()
  await sql(
    "UPDATE space_notification_lease SET owner = 'previous-process', expiresAt = ?",
    now + 700,
  )
  for (let i = 0; i < 8; i++) {
    await sql(
      'INSERT INTO space_notification_retry VALUES (?, ?, ?, ?, 1, ?, ?)',
      did,
      i === 7 ? space : space + i,
      '2222222222222',
      new Uint8Array(32),
      now,
      i === 7 ? now + 60_000 : now,
    )
  }
  await jobs.getByName('notifications').ensure(0)
  await delay(100)
  assert.equal(received.length, 0)
  await eventually(
    async () => !(await sql('SELECT * FROM space_notification_retry')).length,
    'pending notifications did not drain',
  )
  assert.equal(received.length, 1)
  assert.equal(received[0].data.space, space)
  const claims = await verifyJwt(
    received[0].jwt,
    aud,
    'com.atproto.space.notifyRepoUpdate',
    async (iss) => plc.docs.get(iss).verificationMethods.atproto,
  )
  assert.equal(claims.iss, did)
})

test('an alarm cannot run against an interrupted restore when maintenance is cleared', async (t) => {
  const { open } = await fixture(t)
  const maintenance = await open({ PDS_MAINTENANCE_MODE: 'import' })
  assert.equal(await maintenance.db.beginImport('a'.repeat(64)), true)
  const next = await open()
  assert.equal(await next.db.available(), false)
  const job = next.jobs.getByName('publisher')
  await job.ensure(0)
  await delay(250)
  assert.equal(await job.state(), undefined)
  assert.deepEqual(await next.sql('SELECT * FROM spaces_migration_state'), [])
})

const endpoint = 'https://endpoint.fixture.org'
const notice = 'com.atproto.space.notifySpaceUpdate'

async function syncerFixture(t) {
  const received = []
  const { open, bindings } = await fixture(t, async (req, plc) => {
    if (new URL(req.url).hostname === 'plc.test') return plc.outboundService(req)
    assert.equal(req.url, endpoint + '/xrpc/' + notice)
    received.push(await req.json())
    return new Response(null, { status: 200 })
  })
  const { mf, sql, jobs } = await open()
  const { did, accessJwt: token } = await signup(mf, bindings)
  const { space } = await ok(
    rpc(mf, 'com.atproto.space.createSpace', {
      token,
      body: { spaceType: 'com.example.group', policy: { $type: 'com.atproto.memberspace.policy' } },
    }),
  )
  const actor = (await mf.getDurableObjectNamespace('DB')).getByName('actor:' + did)
  const actorRows = async (statement, ...args) => {
    const result = await actor.query([{ sql: statement, args }])
    assert.ok(!result.error, result.error)
    return result.rows
  }
  const register = (id, expiry = Date.now() - 60_000) =>
    actorRows(
      'INSERT INTO space_notify_registration VALUES (?,?,?,?,0)',
      space,
      endpoint,
      id,
      new Date(expiry).toISOString(),
    )
  const write = (rkey) =>
    ok(
      rpc(mf, 'com.atproto.space.createRecord', {
        token,
        body: {
          space,
          repo: did,
          collection: 'com.example.test',
          rkey,
          validate: false,
          record: { $type: 'com.example.test', text: 'synthetic' },
        },
      }),
    )
  const remove = () => ok(rpc(mf, 'com.atproto.space.deleteSpace', { token, body: { space } }))
  return { open, sql, jobs, actorRows, register, write, remove, did, space, received }
}

test('expired registrations persist once and a deletion supersedes the undelivered expiry', async (t) => {
  const { open, sql, actorRows, register, write, remove, space, received } = await syncerFixture(t)
  await sql(
    "UPDATE space_notification_lease SET owner = 'old-process', expiresAt = ?",
    Date.now() + 60_000,
  )
  await register('expired')
  await write('first')
  const [first] = await sql('SELECT * FROM space_syncer_notification_retry')
  const [writer] = await actorRows('SELECT spaceRev FROM space_writer WHERE space=?', space)
  assert.deepEqual(JSON.parse(first.noticeJson), {
    $type: notice + '#registrationExpired',
    spaceRev: writer.spaceRev,
  })
  assert.equal(first.attempts, 0)
  assert.equal(first.expiresAt - first.retryAt, 72 * 60 * 60 * 1000)
  assert.deepEqual(await actorRows('SELECT expiryNotified FROM space_notify_registration'), [
    { expiryNotified: 1 },
  ])
  await write('second')
  assert.deepEqual(await sql('SELECT * FROM space_syncer_notification_retry'), [first])
  await remove()
  const deleted = { $type: notice + '#spaceDeleted' }
  assert.deepEqual(
    (await sql('SELECT noticeJson FROM space_syncer_notification_retry')).map((r) =>
      JSON.parse(r.noticeJson),
    ),
    [deleted],
  )
  assert.deepEqual(received, [])
  const resumed = await open()
  await resumed.sql('UPDATE space_notification_lease SET expiresAt = 0')
  await resumed.jobs.getByName('notifications').ensure(0)
  await eventually(
    async () => !(await resumed.sql('SELECT 1 FROM space_syncer_notification_retry')).length,
    'pending deletion was not delivered on restart',
  )
  assert.deepEqual(received, [{ space, token: 'expired', update: deleted }])
})

test('renewal cancels a queued expiry while active syncers keep receiving writes', async (t) => {
  const { sql, jobs, actorRows, register, write, received } = await syncerFixture(t)
  await sql(
    "UPDATE space_notification_lease SET owner = 'old-process', expiresAt = ?",
    Date.now() + 60_000,
  )
  await register('expired')
  await register('active', Date.now() + 60_000)
  await write('first')
  await eventually(() => received.length === 1, 'active syncer did not receive its update')
  assert.equal(received[0].token, 'active')
  assert.equal(received[0].update.$type, 'com.atproto.space.defs#repoWrite')
  assert.deepEqual(await sql('SELECT token FROM space_syncer_notification_retry'), [
    { token: 'expired' },
  ])
  await actorRows(
    'UPDATE space_notify_registration SET expiresAt=?, expiryNotified=0 WHERE token=?',
    new Date(Date.now() + 60_000).toISOString(),
    'expired',
  )
  await sql('UPDATE space_notification_lease SET expiresAt = 0')
  await jobs.getByName('notifications').ensure(0)
  await eventually(
    async () => !(await sql('SELECT 1 FROM space_syncer_notification_retry')).length,
    'the stale expiry was not discarded',
  )
  assert.equal(received.length, 1)
  await write('second')
  await eventually(() => received.length === 3, 'renewed syncer did not receive the next update')
  assert.deepEqual(
    received
      .slice(1)
      .map((r) => r.token)
      .sort(),
    ['active', 'expired'],
  )
  assert.ok(received.every((r) => r.update.$type === 'com.atproto.space.defs#repoWrite'))
})

test('an actor alarm recovers more than one page of deleted registrations after an interrupted handoff', async (t) => {
  const { open, sql, actorRows, register, remove, did, space, received } = await syncerFixture(t)
  const tokens = Array.from({ length: 27 }, (_, i) => 'syncer-' + i)
  for (const token of tokens) await register(token, Date.now() + 60_000)
  // Simulate a directory outage immediately after the actor transaction
  // commits. The actor must retain the only remaining copy of the addresses.
  await sql('ALTER TABLE space_syncer_notification_retry RENAME TO temporarily_offline')
  await remove()
  await remove()
  assert.equal((await actorRows('SELECT 1 FROM pdsflare_syncer_outbox')).length, tokens.length)
  assert.equal((await actorRows('SELECT 1 FROM space_notify_registration')).length, 0)
  assert.deepEqual(received, [])
  await sql('ALTER TABLE temporarily_offline RENAME TO space_syncer_notification_retry')
  const paused = await open({ PDS_MAINTENANCE_MODE: 'backup' })
  const actor = (await paused.mf.getDurableObjectNamespace('DB')).getByName('actor:' + did)
  await assert.rejects(actor.backupInfo(), /Drain pending/)
  const resumed = await open()
  await eventually(
    async () =>
      received.length >= tokens.length &&
      !(await resumed.sql('SELECT 1 FROM space_syncer_notification_retry')).length,
    'cold actor alarm did not recover pending deletions',
    18_000,
  )
  assert.deepEqual(received.map((r) => r.token).sort(), tokens.sort())
  for (const message of received) {
    assert.equal(message.space, space)
    assert.deepEqual(message.update, { $type: notice + '#spaceDeleted' })
  }
  const recovered = (await resumed.mf.getDurableObjectNamespace('DB')).getByName('actor:' + did)
  assert.deepEqual(
    (await recovered.query([{ sql: 'SELECT 1 FROM pdsflare_syncer_outbox', args: [] }])).rows,
    [],
  )
})

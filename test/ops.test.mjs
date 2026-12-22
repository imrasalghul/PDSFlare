import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runOps } from '../scripts/ops.mjs'
import { ok, plcFixture, rpc, signup } from './client.mjs'
import { testBindings, worker } from './worker.mjs'

const origin = 'http://localhost:8787'
const endpoint = origin + '/_pdsflare/ops'

test('operator CLI validates target, confirmation, DID and batch sizes before transmission', async () => {
  const secret = randomBytes(32).toString('hex')
  const sent = []
  const exec = (argv, target = origin) =>
    runOps(argv, {
      env: { PDS_ORIGIN: target, PDS_MAINTENANCE_SECRET: secret },
      send: async (url, init) => {
        assert.equal(init.redirect, 'error')
        assert.equal(url, endpoint)
        assert.equal(init.headers.authorization, 'Bearer ' + secret)
        sent.push(JSON.parse(init.body))
        return Response.json({ failed: [] })
      },
      report() {},
    })
  const did = 'did:plc:abcdefghijklmnopqrstuvwx'
  await assert.rejects(exec(['publish-identity', did], 'http://pds.example'), /HTTPS/)
  await assert.rejects(exec(['rebuild-repo', did]), /--yes/)
  await assert.rejects(exec(['rotate-keys', 'did:web:example.com', '--yes']), /did:plc/)
  await assert.rejects(exec(['publish-identity', did, 'not-a-DID']), /valid DIDs/)
  await assert.rejects(exec(['sequencer-recovery', '-1', '--yes']), /integer/)
  assert.equal(sent.length, 0)
  await exec(['publish-identity', ...Array(26).fill(did)])
  assert.deepEqual(
    sent.map((batch) => batch.dids.length),
    [25, 1],
  )
})

test('all eight maintenance commands run with isolated SQLite state and preserve record CIDs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pds-ops-'))
  const bindings = testBindings({ PDS_MAINTENANCE_SECRET: randomBytes(32).toString('hex') })
  const plc = plcFixture()
  const open = (mode) =>
    worker(mode ? { ...bindings, PDS_MAINTENANCE_MODE: mode } : bindings, {
      resourcePersistencePath: join(root, 'storage'),
      outboundService: plc.outboundService,
    })
  let mf = open()
  t.after(async () => {
    await mf.dispose()
    await rm(root, { recursive: true, force: true })
  })
  assert.equal((await mf.dispatchFetch(endpoint)).status, 404)
  const { did, accessJwt } = await signup(mf, bindings)
  const collection = 'app.bsky.feed.post'
  const record = {
    $type: collection,
    text: 'Preserve this record',
    createdAt: new Date().toISOString(),
  }
  const original = await ok(
    rpc(mf, 'com.atproto.repo.createRecord', {
      token: accessJwt,
      body: { repo: did, collection, record },
    }),
  )
  const before = plc.docs.get(did).verificationMethods
  await mf.dispose()
  mf = open('ops')
  assert.equal((await mf.dispatchFetch(origin + '/xrpc/_health')).status, 503)
  assert.equal((await mf.dispatchFetch(endpoint, { method: 'POST' })).status, 503)
  const send = (body) =>
    mf.dispatchFetch(endpoint, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + bindings.PDS_MAINTENANCE_SECRET,
      },
    })
  assert.equal((await send({ command: 'rebuild-repo', did })).status, 400)
  assert.equal(
    (await send({ command: 'publish-identity', dids: [did], sql: 'SELECT 1' })).status,
    400,
  )
  const exec = async (...argv) => {
    const results = []
    await runOps(argv, {
      env: { PDS_ORIGIN: origin, PDS_MAINTENANCE_SECRET: bindings.PDS_MAINTENANCE_SECRET },
      send: (url, init) => mf.dispatchFetch(url, init),
      report: (result) => results.push(result),
    })
    return results
  }
  const file = join(root, 'list.txt')
  await writeFile(file, did + '\r\n')
  for (const args of [
    ['publish-identity', did],
    ['publish-identity-file', file, '0'],
    ['rotate-keys', did, '--yes'],
    ['rotate-keys-file', file, '2', '--yes'],
    ['rebuild-repo', did, '--yes'],
  ]) {
    const [report] = await exec(...args)
    assert.deepEqual(report.completed, [did])
  }
  assert.deepEqual(plc.docs.get(did).verificationMethods, before)

  // Remove only this fixture's actor storage. Replay must reconstruct it
  // from the original signed sequencer events and mark new keys unpublished.
  const db = await mf.getDurableObjectNamespace('DB')
  await db.getByName('actor:' + did).deleteActor()
  const replay = await exec('sequencer-recovery', '0', '2', '--yes')
  assert.ok(replay[0].cursor >= 5)
  assert.equal(replay.at(-1).done, true)
  const rotation = await exec('rotate-keys-recovery', '--yes')
  assert.deepEqual(rotation[0].completed, [did])
  assert.notEqual(plc.docs.get(did).verificationMethods.atproto, before.atproto)
  assert.notEqual(plc.docs.get(did).verificationMethods.atproto_kem, before.atproto_kem)
  assert.deepEqual(await exec('rotate-keys-recovery', '--yes'), [{ done: true }])
  // A second recovery of the same DID must publish the fresh keys too.
  const firstRecovery = plc.docs.get(did).verificationMethods
  await db.getByName('actor:' + did).deleteActor()
  await exec('sequencer-recovery', '--yes')
  const repeated = await exec('rotate-keys-recovery', '--yes')
  assert.deepEqual(repeated[0].completed, [did])
  assert.notEqual(plc.docs.get(did).verificationMethods.atproto, firstRecovery.atproto)
  assert.notEqual(plc.docs.get(did).verificationMethods.atproto_kem, firstRecovery.atproto_kem)
  // The internal DB fixture can seed a failed recovery. No HTTP endpoint
  // accepts SQL or arbitrary table names from an operator.
  await db.getByName('sequencer').query([
    {
      sql: 'INSERT INTO failed (did,error,fixed) VALUES (?,?,0)',
      args: [did, 'fixture failure'],
    },
  ])
  const repair = await exec('recovery-repair-repos', '--yes')
  assert.ok(repair.some((result) => result.completed?.includes(did)))
  assert.equal(repair.at(-1).done, true)

  await mf.dispose()
  mf = open()
  const restored = await ok(
    rpc(mf, 'com.atproto.repo.getRecord', {
      params: { repo: did, collection, rkey: original.uri.split('/').at(-1) },
    }),
  )
  assert.equal(restored.cid, original.cid)
  assert.deepEqual(restored.value, record)
})

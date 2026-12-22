import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decode } from '@atproto/lex-cbor'
import { cidForRawBytes } from '@atproto/lex-data'
import { verifyRepoCar } from '@atproto/repo'
import { testBindings, worker } from './worker.mjs'
import { ok, plcFixture, rpc, signup } from './client.mjs'
import { profileWrites } from './writes-profile.mjs'

const endpoint = 'com.atproto.repo.applyWrites'
const collection = 'com.example.batch'
const operations = (action, count, prefix = 'row', padding = '') =>
  Array.from({ length: count }, (_, i) => ({
    $type: endpoint + '#' + action,
    collection,
    rkey: prefix + i,
    ...(action === 'delete'
      ? {}
      : { value: { $type: collection, text: action + prefix + i + padding } }),
  }))

test('sparse batches avoid replaying the entire block list on every record', async () => {
  // Use work counters instead of timings, which vary by machine.
  const profile = await profileWrites({ fill: 5, bytes: 4000, upload: true })
  assert.deepEqual(
    profile.map((p) => p.action),
    ['create', 'update', 'delete'],
  )
  for (const p of profile) {
    assert(p.calls > 0 && p.calls < 64, JSON.stringify(p))
    assert(p.blobBytes > 0 && p.blobBytes < 2_000_000, JSON.stringify(p))
  }
})

async function fixture(t) {
  const bindings = testBindings()
  const { docs, outboundService } = plcFixture()
  const mf = worker(bindings, { outboundService })
  t.after(() => mf.dispose())
  const { did, accessJwt: token } = await signup(mf, bindings)
  const apply = (writes, swapCommit) =>
    rpc(mf, endpoint, {
      token,
      body: { repo: did, validate: false, writes, swapCommit },
    })
  const namespace = await mf.getDurableObjectNamespace('DB')
  const query =
    (name) =>
    async (sql, ...args) => {
      const res = await namespace.getByName(name).query([{ sql, args }])
      assert.equal(res.error, undefined)
      return res.rows
    }
  const actor = query('actor:' + did)
  const seq = query('sequencer')
  const latest = () => ok(rpc(mf, 'com.atproto.sync.getLatestCommit', { params: { did } }))
  const eventCount = async () =>
    (await seq('SELECT count(*) AS n FROM repo_seq WHERE did=?', did))[0].n
  const lastEvent = async () => {
    const [row] = await seq(
      "SELECT event FROM repo_seq WHERE did=? AND eventType='append' ORDER BY seq DESC LIMIT 1",
      did,
    )
    return decode(new Uint8Array(row.event))
  }
  const verify = async () => {
    const car = await rpc(mf, 'com.atproto.sync.getRepo', { params: { did } })
    assert.equal(car.status, 200)
    return verifyRepoCar(
      new Uint8Array(await car.arrayBuffer()),
      did,
      docs.get(did).verificationMethods.atproto,
    )
  }
  return { mf, token, did, apply, actor, latest, eventCount, lastEvent, verify }
}

test('200 creates, updates and deletes preserve signed data, event order and previous CIDs', async (t) => {
  const { apply, did, latest, eventCount, lastEvent, verify, actor } = await fixture(t)
  const before = await eventCount()
  const initial = await latest()
  const overflow = await apply(operations('create', 201))
  assert.equal(overflow.status, 400)
  assert.equal((await overflow.json()).error, 'InvalidRequest')
  assert.equal(await eventCount(), before)
  let previous = { commit: initial, results: [] }
  for (const action of ['create', 'update', 'delete']) {
    const writes = operations(action, 200, 'row', 'x'.repeat(4660))
    const result = await ok(apply(writes, previous.commit.cid))
    assert.equal(result.results.length, 200)
    assert.deepEqual(await latest(), result.commit)
    const event = await lastEvent()
    assert.equal(event.commit.toString(), result.commit.cid)
    assert.equal(event.since, previous.commit.rev)
    assert.equal(event.ops.length, 200)
    const { creates, commit } = await verify()
    assert.equal(commit.cid.toString(), result.commit.cid)
    assert.equal(creates.length, action === 'delete' ? 0 : 200)
    const verified = new Map(creates.map((c) => [c.collection + '/' + c.rkey, c.cid.toString()]))
    for (const [i, row] of result.results.entries()) {
      const path = collection + '/' + writes[i].rkey
      const op = event.ops[i]
      assert.equal(row.$type, endpoint + '#' + action + 'Result')
      assert.equal(op.action, action)
      assert.equal(op.path, path)
      assert.equal(op.prev?.toString(), previous.results[i]?.cid)
      if (action === 'delete') {
        assert.equal(op.cid, null)
      } else {
        assert.equal(row.uri, 'at://' + did + '/' + path)
        assert.equal(row.cid, verified.get(path))
        assert.equal(op.cid.toString(), row.cid)
      }
    }
    previous = result
  }
  assert.deepEqual(await actor('SELECT * FROM record'), [])
  assert.equal(await eventCount(), before + 3)
})

test('two batches racing on the same swap commit persist exactly one result', async (t) => {
  const { apply, latest, eventCount, verify } = await fixture(t)
  const before = await eventCount()
  const original = await latest()
  const responses = await Promise.all(
    ['left', 'right'].map((prefix) => apply(operations('create', 200, prefix), original.cid)),
  )
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 400])
  const winner = responses.findIndex((r) => r.status === 200)
  const success = await ok(responses[winner])
  assert.equal((await responses[1 - winner].json()).error, 'InvalidSwap')
  assert.deepEqual(await latest(), success.commit)
  const { creates } = await verify()
  assert.equal(creates.length, 200)
  assert(creates.every(({ rkey }) => rkey.startsWith(['left', 'right'][winner])))
  assert.equal(await eventCount(), before + 1)
})

test('concurrent batches without a swap resubmit against the new root exactly once', async (t) => {
  const { apply, eventCount, verify, lastEvent } = await fixture(t)
  const before = await eventCount()
  const results = await Promise.all(
    ['left', 'right'].map((prefix) => ok(apply(operations('create', 200, prefix)))),
  )
  const { commit, creates } = await verify()
  assert.equal(creates.length, 400)
  assert.equal(await eventCount(), before + 2)
  const event = await lastEvent()
  assert.equal(event.commit.toString(), commit.cid.toString())
  assert.deepEqual([event.since, event.rev].sort(), results.map((r) => r.commit.rev).sort())
  const paths = new Map(creates.map((c) => [c.rkey, c.cid.toString()]))
  for (const { uri, cid } of results.flatMap((result) => result.results)) {
    assert.equal(paths.get(uri.split('/').at(-1)), cid)
  }
})

test('missing blobs and SQL failure at final commit leave no records, blocks or sequencer events', async (t) => {
  const { mf, did, token, apply, latest, eventCount, verify, actor } = await fixture(t)
  const original = await latest()
  const before = await eventCount()
  const blocks = await actor('SELECT cid FROM repo_block ORDER BY cid')
  const unchanged = async () => {
    assert.deepEqual(await latest(), original)
    assert.deepEqual(await actor('SELECT * FROM record'), [])
    assert.deepEqual(await actor('SELECT * FROM record_blob'), [])
    assert.deepEqual(await actor('SELECT cid FROM repo_block ORDER BY cid'), blocks)
    assert.deepEqual(await actor('SELECT * FROM pdsflare_pending'), [])
    assert.equal(await eventCount(), before)
    assert.deepEqual((await verify()).creates, [])
  }
  const missing = operations('create', 2)
  const cid = await cidForRawBytes(Buffer.from('missing'))
  missing[1].value.file = {
    $type: 'blob',
    ref: { $link: cid.toString() },
    mimeType: 'application/octet-stream',
    size: 7,
  }
  const failure = await apply(missing)
  assert.equal(failure.status, 400)
  assert.equal((await failure.json()).error, 'BlobNotFound')
  await unchanged()
  // Fail only after the root, blocks and event have been prepared. The
  // ordinary PDS schema has no uniqueness constraint on the collection.
  const { blob } = await ok(
    rpc(mf, 'com.atproto.repo.uploadBlob', { token, body: Buffer.from('recoverable') }),
  )
  const [pending] = await actor('SELECT tempKey FROM blob')
  const writes = operations('create', 2)
  writes[0].value.file = blob
  await actor('CREATE UNIQUE INDEX fail_batch ON record(collection)')
  const rejected = await apply(writes)
  assert.equal(rejected.status, 500)
  await rejected.text()
  await unchanged()
  assert.deepEqual(await actor('SELECT tempKey FROM blob'), [pending])
  assert(await (await mf.getR2Bucket('BLOBS')).head('tmp/' + did + '/' + pending.tempKey))
  await actor('DROP INDEX fail_batch')
  await ok(apply(writes))
  assert.equal(await eventCount(), before + 1)
  assert.deepEqual(await actor('SELECT tempKey FROM blob'), [{ tempKey: null }])
})

test('batched links validate pending blobs and track a shared upload across updates and deletes', async (t) => {
  const { mf, token, did, apply, actor, eventCount } = await fixture(t)
  const payload = Buffer.from('shared image bytes')
  const { blob } = await ok(rpc(mf, 'com.atproto.repo.uploadBlob', { token, body: payload }))
  const before = await eventCount()
  const creates = operations('create', 200)
  for (const create of creates) create.value.photo = blob
  for (const [error, change] of [
    ['InvalidSize', { size: 100 }],
    ['InvalidMimeType', { mimeType: 'image/png' }],
  ]) {
    creates.at(-1).value.photo = { ...blob, ...change }
    const res = await apply(creates)
    assert.equal(res.status, 400)
    assert.equal((await res.json()).error, error)
    assert.deepEqual(await actor('SELECT * FROM record_blob'), [])
    assert((await actor('SELECT tempKey FROM blob'))[0].tempKey)
    assert.equal(await eventCount(), before)
  }
  creates.at(-1).value.photo = blob
  await ok(apply(creates))
  const links = () => actor('SELECT count(*) n FROM record_blob WHERE blobCid=?', blob.ref.$link)
  assert.deepEqual(await links(), [{ n: 200 }])
  assert.deepEqual(await actor('SELECT tempKey FROM blob'), [{ tempKey: null }])
  const updates = operations('update', 200)
  updates[0].value.photo = blob
  await ok(apply(updates))
  assert.deepEqual(await links(), [{ n: 1 }])
  const get = () => rpc(mf, 'com.atproto.sync.getBlob', { params: { did, cid: blob.ref.$link } })
  const res = await get()
  assert.equal(res.status, 200)
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), payload)
  await ok(apply(operations('delete', 200)))
  assert.deepEqual(await links(), [{ n: 0 }])
  assert.deepEqual(await actor('SELECT * FROM blob'), [])
  assert.equal((await (await get()).json()).error, 'BlobNotFound')
  assert.equal(await eventCount(), before + 3)
})

test('mixed actions preserve takedowns, replace backlinks and retain a shared record block', async (t) => {
  const { did, apply, actor, lastEvent, verify } = await fixture(t)
  const graph = 'app.bsky.graph.follow'
  const follow = (action, rkey, subject) => ({
    $type: endpoint + '#' + action,
    collection: graph,
    rkey,
    ...(action === 'delete' ? {} : { value: { $type: graph, subject } }),
  })
  const original = await ok(apply(['one', 'two', 'three'].map((key) => follow('create', key, did))))
  const uri = (key) => 'at://' + did + '/' + graph + '/' + key
  await actor('UPDATE record SET takedownRef=? WHERE uri=?', 'hold', uri('one'))
  const second = 'did:web:second.example'
  await ok(
    apply([
      follow('update', 'one', second),
      follow('delete', 'two'),
      follow('create', 'four', second),
    ]),
  )
  const [firstOp, secondOp, thirdOp] = (await lastEvent()).ops
  assert.equal(firstOp.prev.toString(), original.results[0].cid)
  assert.equal(secondOp.prev.toString(), original.results[1].cid)
  assert.equal(thirdOp.prev, undefined)
  assert.deepEqual(await actor('SELECT takedownRef FROM record WHERE uri=?', uri('one')), [
    { takedownRef: 'hold' },
  ])
  assert.deepEqual(await actor('SELECT uri, linkTo FROM backlink ORDER BY uri'), [
    { uri: uri('four'), linkTo: second },
    { uri: uri('one'), linkTo: second },
    { uri: uri('three'), linkTo: did },
  ])
  const { creates } = await verify()
  assert.equal(creates.length, 3)
  assert.equal(creates.find((c) => c.rkey === 'three').cid.toString(), original.results[2].cid)
  // Two writes to the same URI must use the upstream index order.
  await ok(apply([follow('delete', 'one'), follow('create', 'one', did)]))
  assert.deepEqual(await actor('SELECT takedownRef FROM record WHERE uri=?', uri('one')), [
    { takedownRef: null },
  ])
  assert.deepEqual(await actor('SELECT linkTo FROM backlink WHERE uri=?', uri('one')), [
    { linkTo: did },
  ])
  assert.equal((await verify()).creates.length, 3)
})

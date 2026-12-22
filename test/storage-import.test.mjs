import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { TID } from '@atproto/common'
import { Secp256k1Keypair } from '@atproto/crypto'
import { encode } from '@atproto/lex-cbor'
import { cidForCbor, cidForRawBytes } from '@atproto/lex-data'
import {
  BlockMap,
  MemoryBlockstore,
  Repo,
  WriteOpAction,
  blocksToCarFile,
  signCommit,
  verifyRepoCar,
} from '@atproto/repo'
import {
  RepoCommit,
  readRepoStar,
  readSpaceMetaStar,
  serializeRecord,
  writeRepoStar,
  writeSpaceMetaStar,
} from '@atproto/space'
import { ok, plcFixture, rpc, signup } from './client.mjs'
import { testBindings, worker } from './worker.mjs'
import { native } from './native.mjs'

const collection = 'com.example.archive'
const payload = Buffer.from('post-migration upload')
const image = {
  $type: 'blob',
  ref: await cidForRawBytes(payload),
  size: payload.length,
  mimeType: 'application/octet-stream',
}
const count = Number(process.env.PDS_ARCHIVE_TEST_RECORD_COUNT || 1100)
// PDS_ARCHIVE_TEST_RECORD_BYTES=81920 exercises an 86 MiB archive.
const padding = 'x'.repeat(Number(process.env.PDS_ARCHIVE_TEST_RECORD_BYTES || 3072))
const records = Array.from({ length: count }, (_, i) => ({
  action: WriteOpAction.Create,
  rkey: String(i).padStart(5, '0'),
  collection,
  record: { $type: collection, i, padding, ...(i === 0 ? { image } : {}) },
}))

async function create(t) {
  const bindings = testBindings({ PDS_MAX_REPO_IMPORT_SIZE: String(100 * 1024 * 1024) })
  const mf = worker(bindings, { outboundService: plcFixture().outboundService })
  t.after(() => mf.dispose())
  const { did, accessJwt: token } = await signup(mf, bindings)
  return { did, token, mf }
}

async function compare(t, run) {
  let expected
  for (const name of ['native', 'worker']) {
    await t.test(name, async (t) => {
      const dir = await mkdtemp(join(tmpdir(), 'pds-archive-'))
      const bindings = testBindings()
      const plc = plcFixture()
      const host =
        name === 'native'
          ? await native(dir, bindings, plc)
          : worker(bindings, { outboundService: plc.outboundService })
      t.after(async () => {
        await host.dispose()
        await rm(dir, { recursive: true, force: true })
      })
      const result = await run(host, bindings)
      if (name === 'native') expected = result
      else assert.deepEqual(result, expected)
    })
  }
}

async function archive(response, type) {
  const res = await response
  if (res.status !== 200) assert.fail(await res.text())
  assert(res.headers.get('content-type').startsWith(type))
  return new Uint8Array(await res.arrayBuffer())
}

async function invalid(response, error) {
  const res = await response
  const message = await res.text()
  assert.equal(res.status, 400, message)
  assert.equal(JSON.parse(message).error, error, message)
}

// A validly signed root may still describe a graph that is not a tree.
async function sharedSubtree(did, key) {
  const blocks = new BlockMap()
  const value = await blocks.add({ $type: collection })
  const entry = (rkey, t) => ({ p: 0, k: Buffer.from(collection + '/' + rkey), v: value, t })
  const child = await blocks.add({ l: null, e: [entry('child', null)] })
  const data = await blocks.add({ l: child, e: [entry('parent', child)] })
  const root = await blocks.add(
    await signCommit({ did, version: 3, rev: TID.nextStr(), prev: null, data }, key),
  )
  return blocksToCarFile(root, blocks)
}

test('CAR import matches native missing and malformed block responses without replacing the current head', (t) =>
  compare(t, async (host, bindings) => {
    const { did, accessJwt: token } = await signup(host, bindings)
    const head = () => ok(rpc(host, 'com.atproto.sync.getLatestCommit', { params: { did } }))
    const original = await head()
    const blocks = new BlockMap()
    const key = await Secp256k1Keypair.create()
    const value = await blocks.add({ $type: collection })
    const absent = await new BlockMap().add({ $type: collection, missing: true })
    const commit = (data) =>
      signCommit({ did, version: 3, rev: TID.nextStr(), prev: null, data }, key).then((signed) =>
        blocks.add(signed),
      )
    const results = []
    async function reject(body, status) {
      const response = await rpc(host, 'com.atproto.repo.importRepo', {
        token,
        body,
        headers: { 'content-type': 'application/vnd.ipld.car' },
      })
      assert.equal(response.status, status)
      results.push(await response.json())
    }
    for (const root of [value, absent, await commit(value), await commit(absent)]) {
      await reject(await blocksToCarFile(root, blocks), 500)
    }
    const node = await blocks.add({
      l: null,
      e: [{ p: 0, k: Buffer.from(collection + '/missing'), v: absent, t: null }],
    })
    await reject(await blocksToCarFile(await commit(node), blocks), 400)
    await reject(await sharedSubtree(did, key), 400)
    assert.match(results.at(-1).message, /node referenced more than once: baf/)
    assert.deepEqual(await head(), original)
    return results
  }))

test('CAR imports refuse ambiguous duplicate record paths before publication', async (t) => {
  const { did, token, mf } = await create(t)
  const head = () => ok(rpc(mf, 'com.atproto.sync.getLatestCommit', { params: { did } }))
  const original = await head()
  const blocks = new BlockMap()
  const key = await Secp256k1Keypair.create()
  const entry = async (n) => ({
    p: 0,
    k: Buffer.from(collection + '/same'),
    t: null,
    v: await blocks.add({ $type: collection, n }),
  })
  const data = await blocks.add({ l: null, e: [await entry(1), await entry(2)] })
  const root = await blocks.add(
    await signCommit({ did, version: 3, rev: TID.nextStr(), prev: null, data }, key),
  )
  await invalid(
    rpc(mf, 'com.atproto.repo.importRepo', {
      token,
      body: await blocksToCarFile(root, blocks),
      headers: { 'content-type': 'application/vnd.ipld.car' },
    }),
    'InvalidRequest',
  )
  assert.deepEqual(await head(), original)
})

test('HTTP / CAR import replaces the tree atomically, accepts diffs and retains original signatures', async (t) => {
  const { did, token, mf } = await create(t)
  const type = 'application/vnd.ipld.car'
  const upload = (body) =>
    rpc(mf, 'com.atproto.repo.importRepo', { token, body, headers: { 'content-type': type } })
  const download = () => archive(rpc(mf, 'com.atproto.sync.getRepo', { params: { did } }), type)
  const latest = () => ok(rpc(mf, 'com.atproto.sync.getLatestCommit', { params: { did } }))
  const key = await Secp256k1Keypair.create()
  const storage = new MemoryBlockstore()
  const commit = await Repo.formatInitCommit(storage, did, key, records)
  const previous = await download()
  await ok(upload(await blocksToCarFile(commit.cid, commit.newBlocks)))
  const first = await latest()
  assert.equal(first.cid, commit.cid.toString())
  const result = await verifyRepoCar(await download(), did, key.did())
  assert.equal(result.creates.length, count)
  const original = await ok(
    rpc(mf, 'com.atproto.repo.getRecord', {
      params: { repo: did, collection, rkey: records[0].rkey },
    }),
  )
  assert.equal(original.value.image.ref.$link, image.ref.toString())
  await invalid(upload(await sharedSubtree(did, key)), 'InvalidRequest')
  await invalid(upload(Uint8Array.of(0xff, 0xff, 0xff, 0x7f)), 'InvalidRequest')
  assert.deepEqual(await latest(), first)

  // Block resolution may fall back to the old tree for a partial CAR.
  const repo = await Repo.createFromCommit(storage, commit)
  const second = await repo.formatCommit(
    [
      {
        action: WriteOpAction.Update,
        collection,
        rkey: records[1].rkey,
        record: { $type: collection, edited: true },
      },
    ],
    key,
  )
  await ok(upload(await blocksToCarFile(second.cid, second.newBlocks)))
  assert.equal((await latest()).cid, second.cid.toString())
  assert.equal((await verifyRepoCar(await download(), did, key.did())).creates.length, count)
  await ok(rpc(mf, 'com.atproto.repo.uploadBlob', { token, body: payload }))
  const get = () =>
    rpc(mf, 'com.atproto.sync.getBlob', { params: { did, cid: image.ref.toString() } })
  assert.deepEqual(Buffer.from(await (await get()).arrayBuffer()), payload)
  await ok(upload(previous))
  // Public CAR import retains even a removed record's blob link upstream.
  assert.deepEqual(Buffer.from(await (await get()).arrayBuffer()), payload)
  assert.equal((await verifyRepoCar(await download(), did)).creates.length, 0)
})

test('CAR imports retain same-account public blob links through updates and deletes without crossing actor stores', (t) =>
  compare(t, async (host, bindings) => {
    const { did, accessJwt: token } = await signup(host, bindings)
    const other = await signup(host, bindings, 'bob.test')
    const blob = (
      await ok(
        rpc(host, 'com.atproto.repo.uploadBlob', {
          token: other.accessJwt,
          body: payload,
        }),
      )
    ).blob
    const { space } = await ok(
      rpc(host, 'com.atproto.space.createSpace', {
        token: other.accessJwt,
        body: {
          spaceType: 'com.example.group',
          policy: { $type: 'com.atproto.memberspace.policy' },
        },
      }),
    )
    await ok(
      rpc(host, 'com.atproto.space.createRecord', {
        token: other.accessJwt,
        body: {
          space,
          repo: other.did,
          collection,
          rkey: 'private',
          validate: false,
          record: { $type: collection, image: blob },
        },
      }),
    )
    const type = 'application/vnd.ipld.car'
    const key = await Secp256k1Keypair.create()
    const cid = blob.ref.$link
    const get = (did) => rpc(host, 'com.atproto.sync.getBlob', { params: { did, cid } })
    const list = (did, since) =>
      ok(
        rpc(host, 'com.atproto.sync.listBlobs', {
          params: { did, ...(since && { since }) },
        }),
      )
    const original = await archive(rpc(host, 'com.atproto.sync.getRepo', { params: { did } }), type)
    const upload = (body) =>
      ok(
        rpc(host, 'com.atproto.repo.importRepo', {
          token,
          body,
          headers: { 'content-type': type },
        }),
      )
    const write = async (record) => {
      const commit = await Repo.formatInitCommit(new MemoryBlockstore(), did, key, [
        { action: WriteOpAction.Create, collection, rkey: 'same', record },
      ])
      await upload(await blocksToCarFile(commit.cid, commit.newBlocks))
    }
    await write({ $type: collection, image })
    await write({ $type: collection, text: 'no blob' })
    assert.deepEqual((await list(did)).cids, [cid])
    await upload(original)
    assert.deepEqual((await list(did)).cids, [cid])
    assert.deepEqual((await list(did, '2222222222222')).cids, [])
    // A link in Alice's CAR grants no access to Bob's private R2 object.
    const missing = await get(did)
    assert.equal(missing.status, 400)
    const reason = await missing.json()
    await invalid(get(other.did), 'BlobNotFound')
    assert.deepEqual((await list(other.did)).cids, [])
    // Uploading the same content to Alice's own store satisfies her link.
    await ok(rpc(host, 'com.atproto.repo.uploadBlob', { token, body: payload }))
    const live = await get(did)
    assert.equal(live.status, 200)
    assert.deepEqual(Buffer.from(await live.arrayBuffer()), payload)
    await invalid(get(other.did), 'BlobNotFound')
    return reason
  }))

test('HTTP / STAR import checks the whole archive, resets the repo and reissues policy records', async (t) => {
  const { did, token, mf } = await create(t)
  const type = 'application/vnd.dasl.star'
  const { space } = await ok(
    rpc(mf, 'com.atproto.space.createSpace', {
      token,
      body: {
        spaceType: 'com.example.group',
        policy: { $type: 'com.atproto.memberspace.policy', publishPolicy: true },
      },
    }),
  )
  const params = { space, repo: did }
  const upload = (body) =>
    rpc(mf, 'com.atproto.space.importRepo', { token, body, headers: { 'content-type': type } })
  const download = () => archive(rpc(mf, 'com.atproto.space.getRepo', { token, params }), type)
  const latest = () => ok(rpc(mf, 'com.atproto.space.getLatestCommit', { token, params }))
  const rows = await Promise.all(
    records.map(({ collection, rkey, record }) => serializeRecord(collection, rkey, record)),
  )
  const state = RepoCommit.fromRecords(rows)
  const commit = state.toCommit({ ...params, rev: TID.nextStr() })
  const star = async (commit, items) =>
    Buffer.concat(await Array.fromAsync(writeRepoStar(commit, items)))
  const previous = await download()
  await ok(upload(await star(commit, rows)))
  const first = await latest()
  const output = await readRepoStar([await download()])
  const imported = await Array.fromAsync(output.records).finally(() =>
    output[Symbol.asyncDispose](),
  )
  assert.equal(imported.filter((r) => r.collection === collection).length, count)
  assert(imported.some((r) => r.collection === 'com.atproto.space.policy'))
  assert.notEqual(output.commit.rev, commit.rev)
  await invalid(upload(await star(commit, rows.slice(1))), 'InvalidRepoFile')
  await invalid(upload(await star({ ...commit, repo: 'did:example:other' }, [])), 'InvalidRepoFile')
  assert.deepEqual(await latest(), first)
  await ok(rpc(mf, 'com.atproto.repo.uploadBlob', { token, body: payload }))
  const get = () =>
    rpc(mf, 'com.atproto.space.getBlob', {
      token,
      params: { ...params, cid: image.ref.toString() },
    })
  assert.deepEqual(Buffer.from(await (await get()).arrayBuffer()), payload)
  await invalid(
    rpc(mf, 'com.atproto.sync.getBlob', { params: { did, cid: image.ref.toString() } }),
    'BlobNotFound',
  )
  await ok(upload(previous))
  await invalid(get(), 'BlobNotFound')
})

test('STAR import checks the complete set hash before DID authorization and canonical encoding', (t) =>
  compare(t, async (host, bindings) => {
    const { did, accessJwt: token } = await signup(host, bindings)
    const rkey = 'entry'
    // Both keys are decodable but the shorter key sorts first in DRISL.
    const bytes = Buffer.concat([
      Uint8Array.of(0xa2),
      encode('$type'),
      encode(collection),
      encode('text'),
      encode('out of order'),
    ])
    const item = { collection, rkey, bytes, cid: await cidForCbor(bytes) }
    const other = 'did:example:other'
    const context = (repo, authority) => ({
      repo,
      space: 'at:space/' + authority + '/com.example.group/absent',
      rev: TID.nextStr(),
    })
    const responses = []
    async function reject(repo, authority, mismatch, expected) {
      const state = RepoCommit.fromRecords(mismatch ? [] : [item])
      const commit = state.toCommit(context(repo, authority))
      const body = Buffer.concat(await Array.fromAsync(writeRepoStar(commit, [item])))
      const response = await rpc(host, 'com.atproto.space.importRepo', {
        token,
        body,
        headers: { 'content-type': 'application/vnd.dasl.star' },
      })
      assert.equal(response.status, 400)
      const result = await response.json()
      assert.equal(result.error, expected)
      responses.push(result)
    }
    await reject(other, did, true, 'InvalidRepoFile')
    await reject(other, did, false, 'RepoMismatch')
    await reject(did, other, true, 'InvalidRepoFile')
    await reject(did, did, false, 'SpaceNotFound')
    await reject(did, other, false, 'InvalidRepoFile')
    assert.match(responses[0].message, /commit data/)
    assert.match(responses.at(-1).message, /not canonical/)
    return responses
  }))

test('HTTP / STAR metadata preserves paginated writers and members and rejects bad policy state', async (t) => {
  const { did, mf, token } = await create(t)
  const type = 'application/vnd.dasl.star'
  const { space } = await ok(
    rpc(mf, 'com.atproto.space.createSpace', {
      token,
      body: {
        spaceType: 'com.example.group',
        policy: {
          $type: 'com.atproto.memberspace.policy',
          publishMembers: true,
          publishPolicy: true,
        },
      },
    }),
  )
  const params = { space, repo: did }
  const repo = () => archive(rpc(mf, 'com.atproto.space.getRepo', { token, params }), type)
  const oldRepo = await repo()
  const download = () =>
    archive(rpc(mf, 'com.atproto.space.exportSpaceMeta', { token, params: { space } }), type)
  const upload = async (data) =>
    rpc(mf, 'com.atproto.space.importSpaceMeta', {
      token,
      body: Buffer.concat(await Array.fromAsync(writeSpaceMetaStar(data))),
      headers: { 'content-type': type },
    })
  const original = await readSpaceMetaStar([await download()])
  const members = Array.from(
    { length: 1101 },
    (_, i) => 'did:example:member' + String(i).padStart(4, '0'),
  )
  const policyState = members.map((did, index) => ({
    key: 'com.atproto.memberspace.member/' + did,
    value: { $type: 'com.atproto.memberspace.member', read: true, write: index % 2 === 0 },
  }))
  const writers = members.map((did, i) => ({
    did,
    repoRev: TID.nextStr(),
    data: new Uint8Array(4096).fill(i),
    spaceRev: TID.nextStr(),
  }))
  const next = { ...original, policyState, writers }
  await ok(upload(next))
  const restored = await download()
  assert.deepEqual(await readSpaceMetaStar([restored]), next)
  // The archive only carried a policy record. The restored configuration
  // must supply the new membership records, set hash and operation log.
  await ok(
    rpc(mf, 'com.atproto.space.importRepo', {
      token,
      body: oldRepo,
      headers: { 'content-type': type },
    }),
  )
  const output = await readRepoStar([await repo()])
  const published = await Array.fromAsync(output.records).finally(() =>
    output[Symbol.asyncDispose](),
  )
  assert.equal(published.length, members.length + 1)
  assert.deepEqual(
    published.filter((r) => r.collection === 'com.atproto.memberspace.member').map((r) => r.rkey),
    members,
  )
  const ops = []
  let cursor
  do {
    const page = await ok(
      rpc(mf, 'com.atproto.space.listRepoOps', {
        token,
        params: { ...params, limit: 100, excludeValues: true, ...(cursor ? { cursor } : {}) },
      }),
    )
    ops.push(...page.ops)
    cursor = page.cursor
  } while (cursor)
  assert.equal(ops[0].collection, 'com.atproto.space.policy')
  assert.deepEqual(
    ops.slice(1).map((op) => op.rkey),
    members,
  )
  assert(ops.every((op) => op.rev === output.commit.rev && op.prev === null))
  // Both policy errors precede a multi-megabyte writer section. The
  // importer must finish reading and return an XRPC error to the sender.
  await invalid(upload({ ...next, policy: { $type: 'com.example.unknown' } }), 'UnsupportedPolicy')
  await invalid(
    upload({ ...next, policyState: [...policyState, { key: 'unknown', value: {} }] }),
    'InvalidSpaceMeta',
  )
  // Authority checks in the pinned handler precede policy validation.
  await invalid(
    upload({
      ...original,
      space: space.replace(did, 'did:example:other'),
      policy: { $type: 'com.example.unknown' },
    }),
    'NotAuthorized',
  )
  assert.deepEqual(await download(), restored)
  await ok(upload(original))
  assert.deepEqual(await readSpaceMetaStar([await download()]), original)
})

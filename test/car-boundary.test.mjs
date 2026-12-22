import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TID } from '@atproto/common'
import { Secp256k1Keypair } from '@atproto/crypto'
import { encodeCarBlock } from '@atproto/car'
import { encode } from '@atproto/lex-cbor'
import { cidForCbor } from '@atproto/lex-data'
import { MST, MemoryBlockstore, blocksToCarFile, signCommit } from '@atproto/repo'
import { ok, plcFixture, rpc, signup } from './client.mjs'
import { testBindings, worker } from './worker.mjs'

// Keep the test client bounded too. Construct a real signed repository
// with 600 distinct records, then recreate their frames as we send them.
// Every frame is referenced by the MST, including the size-adjusted last record.
const collection = 'com.example.sized'
const limit = 314_572_800
const total = 600
const key = (i) => 'item' + String(i).padStart(4, '0')
async function frame(i, size = 524_000) {
  const bytes = encode({ $type: collection, i, data: 'x'.repeat(size) })
  const cid = await cidForCbor(bytes)
  return { cid, block: encodeCarBlock({ cid, bytes }) }
}
async function repository(did) {
  const signer = await Secp256k1Keypair.create()
  let tree = await MST.create(new MemoryBlockstore())
  let size = 0
  for (let i = 0; i < total - 1; i++) {
    const { cid, block } = await frame(i)
    tree = await tree.add(collection + '/' + key(i), cid)
    size += block.length
  }
  async function finish(lastSize) {
    const { cid, block } = await frame(total - 1, lastSize)
    const end = await tree.add(collection + '/' + key(total - 1), cid)
    const { root, blocks } = await end.getUnstoredBlocks()
    const head = await blocks.add(
      await signCommit({ did, version: 3, rev: TID.nextStr(), prev: null, data: root }, signer),
    )
    const start = await blocksToCarFile(head, blocks)
    return { head, start, block, bytes: start.length + size + block.length }
  }
  const estimate = await finish(524_000)
  const car = await finish(524_000 + limit - estimate.bytes)
  assert.equal(car.bytes, limit)
  return car
}

test('CAR import streams a signed 300 MiB repository and rejects one additional byte without changing the head', async (t) => {
  const b = testBindings({ PDS_MAX_REPO_IMPORT_SIZE: String(limit) })
  const mf = worker(b, { outboundService: plcFixture().outboundService })
  t.after(() => mf.dispose())
  const { did, accessJwt } = await signup(mf, b)
  const car = await repository(did)
  const head = async () =>
    (await ok(rpc(mf, 'com.atproto.sync.getLatestCommit', { params: { did } }))).cid
  async function upload(extra) {
    let i = -1
    const body = new ReadableStream({
      async pull(controller) {
        const n = i++
        if (n === -1) controller.enqueue(car.start.slice())
        else if (n < total - 1) controller.enqueue((await frame(n)).block)
        else if (n === total - 1) controller.enqueue(car.block.slice())
        else if (extra && n === total) controller.enqueue(Uint8Array.of(1))
        else controller.close()
      },
    })
    return mf.dispatchFetch('http://localhost:8787/xrpc/com.atproto.repo.importRepo', {
      method: 'POST',
      duplex: 'half',
      body,
      headers: { 'content-type': 'application/vnd.ipld.car', authorization: 'Bearer ' + accessJwt },
    })
  }
  const original = await head()
  const over = await upload(true)
  const error = await over.text()
  assert.equal(over.status, 413, error)
  assert.equal(await head(), original)
  await ok(upload(false))
  assert.equal(await head(), car.head.toString())
  const last = await ok(
    rpc(mf, 'com.atproto.repo.getRecord', {
      params: { repo: did, collection, rkey: key(total - 1) },
    }),
  )
  assert.equal(last.value.i, total - 1)
  const actor = (await mf.getDurableObjectNamespace('DB')).getByName('actor:' + did)
  const q = await actor.query([{ sql: 'SELECT count(*) n FROM record', args: [] }])
  assert.equal(q.rows[0].n, total)
})

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { verifyRepoCar } from '@atproto/repo'
import { decodeAll } from '@atproto/lex-cbor'
import { worker, testBindings } from './worker.mjs'
import { plcFixture, rpc, signup, ok } from './client.mjs'

export async function subscription(mf, cursor) {
  const path = 'http://localhost:8787/xrpc/com.atproto.sync.subscribeRepos'
  const res = await mf.dispatchFetch(path + (cursor === undefined ? '' : '?cursor=' + cursor), {
    headers: { Upgrade: 'websocket' },
  })
  assert.equal(res.status, 101)
  const socket = res.webSocket
  const queue = []
  let pending
  socket.addEventListener('message', ({ data }) => {
    const msg = Array.from(decodeAll(new Uint8Array(data)))
    if (pending) {
      const fn = pending
      pending = undefined
      fn(msg)
    } else queue.push(msg)
  })
  socket.accept()
  return {
    next() {
      if (queue.length) return queue.shift()
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('Timed out waiting for a sequencer frame')),
          3000,
        )
        pending = (value) => {
          clearTimeout(timer)
          resolve(value)
        }
      })
    },
    close() {
      if (socket.readyState === 1) socket.close(1000, 'done')
    },
  }
}
const collection = 'app.bsky.feed.post'
const post = (repo, text) => ({
  repo,
  collection,
  record: { $type: collection, text, createdAt: new Date().toISOString() },
})
test('live commits, signed CAR, durable restart, subscription replay and FutureCursor', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pdsflare-sync-'))
  const b = testBindings()
  const { docs, outboundService } = plcFixture()
  const open = () => worker(b, { outboundService, resourcePersistencePath: dir })
  let mf = open()
  t.after(async () => {
    await mf.dispose()
    await rm(dir, { recursive: true, force: true })
  })
  const live = await subscription(mf)
  const { did, accessJwt: token } = await signup(mf, b)
  const first = await ok(
    rpc(mf, 'com.atproto.repo.createRecord', { token, body: post(did, 'round trip') }),
  )
  const events = []
  for (let i = 0; i < 8; i++) {
    const [header, body] = await live.next()
    assert.equal(header.op, 1)
    assert.equal(body.seq, i + 1)
    events.push([header, body])
    if (header.t === '#commit' && body.rev === first.commit.rev) break
  }
  assert.deepEqual(
    events.map(([h]) => h.t),
    ['#identity', '#account', '#commit', '#sync', '#commit'],
  )
  const [h, event] = events.at(-1)
  assert.equal(h.t, '#commit')
  assert.equal(event.repo, did)
  assert.equal(event.ops[0].cid.toString(), first.cid)
  assert.equal(event.commit.toString(), first.commit.cid)
  assert.equal(event.ops[0].path, first.uri.split('/').slice(-2).join('/'))
  live.close()
  await mf.dispose()
  mf = open()
  const session = await ok(rpc(mf, 'com.atproto.server.getSession', { token }))
  assert.equal(session.did, did)
  const replay = await subscription(mf, event.seq - 1)
  assert.deepEqual(await replay.next(), events.at(-1))
  const next = await ok(
    rpc(mf, 'com.atproto.repo.createRecord', { token, body: post(did, 'after restart') }),
  )
  const [nextH, nextEvt] = await replay.next()
  assert.equal(nextH.t, '#commit')
  assert.equal(nextEvt.seq, event.seq + 1)
  assert.equal(nextEvt.commit.toString(), next.commit.cid)
  replay.close()
  const future = await subscription(mf, nextEvt.seq + 1)
  const [err, desc] = await future.next()
  assert.equal(err.op, -1)
  assert.equal(desc.error, 'FutureCursor')
  future.close()
  const car = await rpc(mf, 'com.atproto.sync.getRepo', { params: { did } })
  assert.equal(car.status, 200)
  const verified = await verifyRepoCar(
    new Uint8Array(await car.arrayBuffer()),
    did,
    docs.get(did).verificationMethods.atproto,
  )
  assert.equal(verified.creates.length, 2)
})

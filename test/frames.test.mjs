import assert from 'node:assert/strict'
import { on, once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { decodeAll } from '@atproto/lex-cbor'
import { WebSocket } from 'ws'
import { native } from './native.mjs'
import { ok, plcFixture, rpc, signup } from './client.mjs'
import { testBindings, worker } from './worker.mjs'

const path = '/xrpc/com.atproto.sync.subscribeRepos'

async function fixture(t, max = 500) {
  const root = await mkdtemp(join(tmpdir(), 'pds-frames-'))
  const bindings = testBindings({ PDS_MAX_SUBSCRIPTION_BUFFER: String(max) })
  const plc = plcFixture()
  const sockets = new Set()
  let app, server, mf
  t.after(async () => {
    for (const socket of sockets) socket.terminate()
    if (server?.listening) await new Promise((resolve) => server.close(resolve))
    await app?.dispose()
    await mf?.dispose()
    await rm(root, { recursive: true, force: true })
  })
  app = await native(root, bindings, plc, { maxSubscriptionBuffer: max })
  // Express's wrapped listen installs the pinned XRPC upgrade handler.
  server = app.pds.app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  mf = worker(bindings, { host: '127.0.0.1', outboundService: plc.outboundService })
  const urls = [
    'ws://127.0.0.1:' + server.address().port,
    (await mf.ready).origin.replace('http:', 'ws:'),
  ]
  const sequencer = app.pds.ctx.sequencer
  const durable = (await mf.getDurableObjectNamespace('DB')).getByName('sequencer')
  const { did, accessJwt: token } = await signup(app, bindings)
  const collection = 'app.bsky.feed.post'
  await ok(
    rpc(app, 'com.atproto.repo.createRecord', {
      token,
      body: {
        repo: did,
        collection,
        record: {
          $type: collection,
          text: 'websocket comparison',
          createdAt: new Date().toISOString(),
        },
      },
    }),
  )
  const rows = await sequencer.db.db.selectFrom('repo_seq').selectAll().orderBy('seq').execute()
  const seed = rows.map(({ seq, ...row }) => ({ ...row, event: Uint8Array.from(row.event) }))
  const open = async (url, query) => {
    // Bound the TCP shutdown grace after ws has received the close frame.
    // The close code and reason on the wire are still checked below.
    const socket = new WebSocket(url + path + query, { closeTimeout: 200 })
    sockets.add(socket)
    const signal = AbortSignal.timeout(15_000)
    const messages = on(socket, 'message', { signal, close: ['close'] })
    const closed = once(socket, 'close')
    socket.once('close', () => sockets.delete(socket))
    await once(socket, 'open', { signal })
    return {
      closed,
      async next() {
        const frame = await messages.next()
        assert.equal(frame.done, false, 'socket closed before the next event')
        const [bytes, binary] = frame.value
        assert.equal(binary, true)
        const [header, body, ...rest] = decodeAll(bytes)
        assert.deepEqual(rest, [])
        return { header, body, bytes }
      },
      close: () => socket.close(),
    }
  }
  const pair = (query) => Promise.all(urls.map((url) => open(url, query)))
  return { pair, durable, sequencer, seed, rows }
}

async function compare(pair) {
  const [nativeFrame, workerFrame] = await Promise.all(pair.map((s) => s.next()))
  assert.deepEqual(workerFrame.header, nativeFrame.header)
  assert.deepEqual(workerFrame.body, nativeFrame.body)
  assert.deepEqual(workerFrame.bytes, nativeFrame.bytes)
  return nativeFrame
}

async function compareClose(streams, error) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Missing close frame for ' + error)), 5000)
  })
  try {
    const [a, b] = await Promise.race([Promise.all(streams.map((s) => s.closed)), timeout])
    assert.deepEqual(b, a)
    assert.equal(a[0], 1008)
    assert.equal(a[1].toString(), error)
  } finally {
    clearTimeout(timer)
  }
}

test('native and Worker WebSockets replay identical signed events and preserve sequence gaps', async (t) => {
  const { durable, sequencer, seed, rows, pair } = await fixture(t)
  assert.deepEqual(
    await durable.append(seed),
    rows.map((row) => row.seq),
  )
  const streams = await pair('?cursor=0')
  for (const [i, type] of ['identity', 'account', 'commit', 'sync', 'commit'].entries()) {
    const { header, body } = await compare(streams)
    assert.deepEqual(header, { op: 1, t: '#' + type })
    assert.equal(body.seq, rows[i].seq)
    assert.equal(body.time, rows[i].sequencedAt)
  }
  for (const socket of streams) socket.close()

  const old = new Date(Date.now() - 2 * 86_400_000).toISOString()
  await sequencer.db.db
    .updateTable('repo_seq')
    .set({ sequencedAt: old })
    .where('seq', '=', 1)
    .execute()
  await sequencer.db.db
    .updateTable('repo_seq')
    .set({ invalidated: 1 })
    .where('seq', '=', 3)
    .execute()
  await durable.query([
    { sql: 'UPDATE repo_seq SET sequencedAt=? WHERE seq=1', args: [old] },
    { sql: 'UPDATE repo_seq SET invalidated=1 WHERE seq=3', args: [] },
  ])
  const gap = await pair('?cursor=0')
  const info = await compare(gap)
  assert.deepEqual(info.header, { op: 1, t: '#info' })
  assert.equal(info.body.name, 'OutdatedCursor')
  for (const seq of [2, 4, 5]) assert.equal((await compare(gap)).body.seq, seq)
})

test('native and Worker subscription cursor errors match including the WebSocket close', async (t) => {
  const { durable, seed, pair } = await fixture(t)
  await durable.append(seed)
  for (const q of [
    'cursor=99',
    'cursor=bad',
    'cursor=1&cursor=2',
    'cursor=1.2',
    'cursor=9007199254740992',
  ]) {
    const streams = await pair('?' + q)
    const { header, body } = await compare(streams)
    assert.deepEqual(header, { op: -1 })
    assert.equal(body.error, q === 'cursor=99' ? 'FutureCursor' : 'InvalidRequest')
    await compareClose(streams, body.error)
  }
})

test('a live append during multi-page replay reaches both sockets without gaps or duplicates', async (t) => {
  // A zero count limit still pages the replay and allows a multi-frame live burst.
  const { durable, sequencer, seed, pair } = await fixture(t, 0)
  const backlog = Array.from({ length: 385 }, (_, i) => seed[i % seed.length])
  await sequencer.sequenceEvts(backlog)
  const rows = await sequencer.db.db.selectFrom('repo_seq').selectAll().orderBy('seq').execute()
  await durable.append(
    rows.map(({ seq, ...row }) => ({ ...row, event: Uint8Array.from(row.event) })),
  )
  const streams = await pair('?cursor=-1')
  assert.equal((await compare(streams)).body.seq, 1)
  const live = [seed[0], seed[1], seed[4]]
  const [nativeSeq, durableSeq] = await Promise.all([
    sequencer.sequenceEvts(live),
    durable.append(live),
  ])
  assert.deepEqual(durableSeq, nativeSeq)
  for (let n = 2; n <= rows.length + live.length; n++) {
    assert.equal((await compare(streams)).body.seq, n)
  }
  // The next transaction also verifies that the socket has left replay mode.
  const [tail] = await Promise.all([sequencer.sequenceEvts([seed[0]]), durable.append([seed[0]])])
  assert.equal((await compare(streams)).body.seq, tail[0])
})

test('a live burst beyond the subscription buffer reports ConsumerTooSlow', async (t) => {
  const { durable, sequencer, seed, pair } = await fixture(t, 2)
  await durable.append(seed)
  while (sequencer.lastSeen < seed.length)
    await once(sequencer, 'events', { signal: AbortSignal.timeout(5000) })
  const streams = await pair('?cursor=')
  const burst = Array.from({ length: 8 }, () => seed[0])
  await Promise.all([sequencer.sequenceEvts(burst), durable.append(burst)])
  const { header, body } = await compare(streams)
  assert.deepEqual(header, { op: -1 })
  assert.deepEqual(body, { error: 'ConsumerTooSlow', message: 'Stream consumer too slow' })
  await compareClose(streams, body.error)
})

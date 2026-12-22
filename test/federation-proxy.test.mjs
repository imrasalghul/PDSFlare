import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, get } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buffer } from 'node:stream/consumers'
import { test } from 'node:test'
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib'
import { ok, plcFixture, rpc, signup } from './client.mjs'
import { native } from './native.mjs'
import { loopback } from './network/relay.mjs'
import { testBindings, worker } from './worker.mjs'

async function listen(server, cleanup) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup.defer(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })
  return 'http://127.0.0.1:' + server.address().port
}

// Read HTTP bytes directly instead of going through Fetch's transparent
// decoding. A recompressed response could pass a decoded JSON comparison.
async function wire(origin, token, encoding) {
  const req = get(new URL('/xrpc/app.bsky.fixture.read', origin), {
    headers: { authorization: 'Bearer ' + token, 'accept-encoding': encoding },
  })
  const [response] = await once(req, 'response')
  const headers = {}
  for (const key of [
    'content-encoding',
    'content-length',
    'content-type',
    'content-language',
    'atproto-content-labelers',
    'retry-after',
    'set-cookie',
  ])
    headers[key] = response.headers[key]
  return { status: response.statusCode, headers, body: await buffer(response) }
}

const encoders = {
  gzip: (data) => gzipSync(data, { level: 2 }),
  deflate: (data) => deflateSync(data, { level: 2 }),
  br: brotliCompressSync,
}
const size = 65536
const payload = Buffer.from(JSON.stringify({ error: 'Bomb', message: 'a'.repeat(1024 * 1024) }))

test('native and Worker proxy wire bytes, decompression bounds and error mapping', async () => {
  await using cleanup = new AsyncDisposableStack()
  const root = await mkdtemp(join(tmpdir(), 'pds-proxy-test-'))
  cleanup.defer(() => rm(root, { recursive: true, force: true }))
  const plc = plcFixture()
  let status = 200,
    rev,
    encoding,
    bytes
  const host = await listen(
    createServer((_req, res) => {
      res.writeHead(status, {
        'content-type': 'application/json',
        'content-length': bytes.length,
        'content-language': 'en',
        'atproto-content-labelers': 'did:example:labeler',
        'retry-after': '8',
        'set-cookie': 'discard=this',
        ...(encoding && { 'content-encoding': encoding }),
        ...(rev && { 'atproto-repo-rev': rev }),
      })
      res.end(bytes)
    }),
    cleanup,
  )
  const b = testBindings({
    PDS_BSKY_APP_VIEW_URL: host,
    PDS_BSKY_APP_VIEW_DID: 'did:web:appview.test',
    PDS_PROXY_MAX_RESPONSE_SIZE: String(size),
    PDS_LOCAL_DIAGNOSTICS: 'false',
  })
  const nativeServer = await native(root, b, plc, {
    bskyAppViewUrl: host,
    bskyAppViewDid: b.PDS_BSKY_APP_VIEW_DID,
    proxyMaxResponseSize: size,
  })
  cleanup.defer(() => nativeServer.dispose())
  const nativeUrl = await listen(createServer(nativeServer.pds.app), cleanup)
  const mf = worker(b, {
    host: '127.0.0.1',
    unsafeDirectSockets: [{ host: '127.0.0.1', port: 0 }],
    outboundService: {
      async node(req, res) {
        if (req.headers.host !== 'plc.test') return loopback(req, res)
        const response = await plc.outboundService(
          new Request('https://plc.test' + req.url, {
            method: req.method,
            body: req.method === 'POST' ? await buffer(req) : undefined,
          }),
        )
        res.writeHead(response.status, Object.fromEntries(response.headers))
        res.end(Buffer.from(await response.arrayBuffer()))
      },
    },
  })
  cleanup.defer(() => mf.dispose())
  const workerUrl = await mf.unsafeGetDirectURL()

  async function account(server) {
    const { did, accessJwt: token } = await signup(server, b)
    const write = () =>
      ok(
        rpc(server, 'com.atproto.repo.createRecord', {
          token,
          body: {
            repo: did,
            collection: 'app.bsky.feed.post',
            record: {
              $type: 'app.bsky.feed.post',
              text: 'Local post',
              createdAt: new Date().toISOString(),
            },
          },
        }),
      )
    const since = (await write()).commit.rev
    await write()
    return { server, did, token, since }
  }
  const reference = await account(nativeServer)
  const port = await account(mf)
  async function profile({ server, did, token, since }) {
    rev = since
    const r = await rpc(server, 'app.bsky.actor.getProfile', {
      token,
      params: { actor: did },
      headers: { 'accept-encoding': encoding ?? 'identity' },
    })
    return { status: r.status, data: await r.json() }
  }

  for (const [coding, encode] of Object.entries(encoders)) {
    encoding = coding
    bytes = encode(payload)
    assert.ok(bytes.length < size)
    rev = undefined
    status = 200
    const expected = await wire(nativeUrl, reference.token, coding)
    assert.equal(expected.status, 200)
    assert.equal(expected.headers['content-encoding'], coding)
    assert.equal(expected.headers['set-cookie'], undefined)
    assert.deepEqual(expected.body, bytes)
    assert.deepEqual(await wire(workerUrl, port.token, coding), expected, coding)
    const limited = await profile(reference)
    assert.equal(limited.status, 502)
    assert.equal(limited.data.message, 'upstream response too large')
    assert.deepEqual(await profile(port), limited, coding)
    status = 418
    const rejected = await profile(reference)
    assert.equal(rejected.status, 418)
    assert.notEqual(rejected.data.error, 'Bomb')
    assert.deepEqual(await profile(port), rejected, coding)
  }
  encoding = undefined
  status = 200
  bytes = payload
  const overWire = await profile(reference)
  assert.equal(overWire.status, 502)
  assert.deepEqual(await profile(port), overWire)
})

import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import test from 'node:test'
import { verifyJwt } from '@atproto/xrpc-server'
import { ok, plcFixture, rpc, signup } from './client.mjs'
import { native } from './native.mjs'
import { testBindings, worker } from './worker.mjs'

const chat = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa'
const app = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb'
const chatProxy = chat + '#bsky_chat'
const appProxy = app + '#bsky_appview'
const list = 'chat.bsky.convo.listConvos'

async function endpoint(cleanup, service, requests) {
  const server = createServer(async (req, res) => {
    const body = await text(req)
    requests.push({
      authorization: req.headers.authorization,
      method: req.method,
      body,
      path: req.url,
    })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ service }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup.defer(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })
  return 'http://127.0.0.1:' + server.address().port
}

async function appToken(server, user, privileged) {
  const { password } = await ok(
    rpc(server, 'com.atproto.server.createAppPassword', {
      token: user.accessJwt,
      body: { name: privileged ? 'Privileged' : 'Standard', privileged },
    }),
  )
  const session = await ok(
    rpc(server, 'com.atproto.server.createSession', {
      body: { identifier: user.handle, password },
    }),
  )
  return session.accessJwt
}

for (const configured of [false, true]) {
  test(
    'native and Worker proxy Chat with ' +
      (configured ? 'a dedicated service' : 'AppView fallback'),
    async () => {
      await using cleanup = new AsyncDisposableStack()
      const dir = await mkdtemp(join(tmpdir(), 'pds-chat-'))
      cleanup.defer(() => rm(dir, { recursive: true, force: true }))
      const plc = plcFixture()
      const requests = []
      const appUrl = await endpoint(cleanup, 'app', requests)
      const chatUrl = await endpoint(cleanup, 'chat', requests)
      const b = testBindings({
        PDS_BSKY_APP_VIEW_URL: appUrl,
        PDS_BSKY_APP_VIEW_DID: app,
        ...(configured && { PDS_BSKY_CHAT_URL: chatUrl, PDS_BSKY_CHAT_DID: chat }),
      })
      const reference = await native(dir, b, plc, {
        bskyAppViewUrl: appUrl,
        bskyAppViewDid: app,
        ...(configured && { bskyChatUrl: chatUrl, bskyChatDid: chat }),
      })
      cleanup.defer(() => reference.dispose())
      const mf = worker(b, {
        async outboundService(req) {
          const { origin } = new URL(req.url)
          if (origin === 'https://plc.test') return plc.outboundService(req)
          assert.ok(origin === appUrl || origin === chatUrl)
          return fetch(req.url, {
            method: req.method,
            headers: { authorization: req.headers.get('authorization') },
            body: req.body ? await req.arrayBuffer() : undefined,
            redirect: 'error',
          })
        },
      })
      cleanup.defer(() => mf.dispose())

      for (const server of [reference, mf]) {
        const user = await signup(server, b)
        const call = async (
          method,
          target,
          { proxy, body, params, token = user.accessJwt } = {},
        ) => {
          const headers = proxy ? { 'atproto-proxy': proxy } : {}
          const result = await ok(rpc(server, method, { token, headers, body, params }))
          assert.equal(result.service, target)
          assert.equal(requests.length, 1)
          const received = requests.shift()
          assert.equal(received.method, body ? 'POST' : 'GET')
          assert.equal(
            received.path,
            '/xrpc/' + method + (params ? '?' + new URLSearchParams(params) : ''),
          )
          assert.equal(received.body, body ? JSON.stringify(body) : '')
          const serviceToken = received.authorization.slice('Bearer '.length)
          assert.notEqual(serviceToken, token)
          const claims = await verifyJwt(
            serviceToken,
            target === 'app' ? app : chat,
            method,
            async (iss) => plc.docs.get(iss).verificationMethods.atproto,
          )
          assert.equal(claims.iss, user.did)
        }
        await call(list, configured ? 'chat' : 'app')
        await call('chat.bskyextra.convo.listConvos', 'app')
        await call(list, 'app', { proxy: appProxy })
        if (!configured) continue
        await call('CHAT.BSKY.convo.listConvos', 'chat')
        await call('chat.bsky.convo.sendMessage', 'chat', {
          proxy: chatProxy,
          body: { convoId: 'test', message: { text: 'Example' } },
        })
        // An explicit target also controls the buffered pipethrough route.
        await call('app.bsky.actor.getProfile', 'chat', {
          proxy: chatProxy,
          params: { actor: user.did },
        })
        const denied = await rpc(server, list, { token: await appToken(server, user, false) })
        assert.equal(denied.status, 400)
        assert.equal((await denied.json()).error, 'InvalidToken')
        assert.equal(requests.length, 0)
        await call(list, 'chat', { token: await appToken(server, user, true) })
      }
    },
  )
}

test('only the configured Chat target bypasses DID resolution and AppView saturation', async (t) => {
  const chatDid = 'did:web:chat.fixture.org'
  const chatUrl = 'https://messages.fixture.org'
  const b = testBindings({
    PDS_DISABLE_SSRF_PROTECTION: 'false',
    PDS_DID_PLC_URL: 'https://plc.fixture.org',
    PDS_BSKY_CHAT_DID: chatDid,
    PDS_BSKY_CHAT_URL: chatUrl,
    PDS_BSKY_APP_VIEW_DID: app,
    PDS_BSKY_APP_VIEW_URL: 'https://app.fixture.org',
    PDS_BSKY_APP_VIEW_MAX_CONCURRENT_REQUESTS: '1',
    PDS_BSKY_APP_VIEW_MAX_QUEUED_REQUESTS: '0',
  })
  const plc = plcFixture()
  const lookups = []
  const visits = []
  const mf = worker(b, {
    async outboundService(req) {
      const url = new URL(req.url)
      if (url.hostname === 'cloudflare-dns.com') {
        const name = url.searchParams.get('name')
        const type = url.searchParams.get('type') === 'A' ? 1 : 28
        // The trusted, configured endpoint must not be checked by the
        // general proxy. Any accidental preflight would reject this answer.
        const data = name === 'messages.fixture.org' ? '10.0.0.7' : '8.8.8.8'
        return Response.json({
          Status: 0,
          Question: [{ name, type }],
          Answer: type === 1 ? [{ name, type, TTL: 60, data }] : [],
        })
      }
      if (url.hostname === 'plc.fixture.org') {
        return plc.outboundService(new Request('https://plc.test' + url.pathname, req))
      }
      if (url.pathname === '/.well-known/did.json') {
        const id = 'did:web:' + url.hostname
        lookups.push(id)
        return Response.json({
          id,
          service: ['#bsky_chat', '#other'].map((id) => ({
            id,
            type: 'Example',
            serviceEndpoint: 'https://127.0.0.1',
          })),
        })
      }
      visits.push(url.origin)
      return Response.json({ service: 'chat' })
    },
  })
  t.after(() => mf.dispose())
  const { accessJwt: token } = await signup(mf, b)
  const budget = (await mf.getDurableObjectNamespace('FEDERATION')).getByName('appview')
  const grant = await budget.acquire({
    maxRequestsPerSecond: 0,
    maxConcurrentRequests: 1,
    maxQueuedRequests: 0,
    maxQueueMs: 0,
  })
  assert.ok(grant.ok)
  try {
    const limited = await rpc(mf, list, { token, headers: { 'atproto-proxy': appProxy } })
    assert.equal(limited.status, 429)
    assert.equal((await limited.json()).error, 'RateLimitExceeded')
    await ok(rpc(mf, list, { token }))
    await ok(rpc(mf, list, { token, headers: { 'atproto-proxy': chatDid + '#bsky_chat' } }))
    assert.deepEqual(lookups, [])
    for (const proxy of [chatDid + '#other', 'did:web:peer.fixture.org#bsky_chat']) {
      const denied = await rpc(mf, list, { token, headers: { 'atproto-proxy': proxy } })
      assert.equal(denied.status, 502, await denied.text())
    }
    assert.deepEqual(lookups, [chatDid, 'did:web:peer.fixture.org'])
    assert.deepEqual(visits, [chatUrl, chatUrl])
  } finally {
    await budget.release(grant.id)
  }
})

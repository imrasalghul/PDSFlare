import assert from 'node:assert/strict'
import { test } from 'node:test'
import { verifyJwt } from '@atproto/xrpc-server'
import * as packet from 'dns-packet'
import { readBackupTxt } from '../src/federation/dns-wire.ts'
import { ok, plcFixture, rpc, signup } from './client.mjs'
import { testBindings, worker } from './worker.mjs'

const appView = {
  PDS_BSKY_APP_VIEW_DID: 'did:web:appview.test',
  PDS_BSKY_APP_VIEW_URL: 'https://appview.test',
}

function dnsResponse(url, data) {
  const name = url.searchParams.get('name')
  const type = { A: 1, TXT: 16, AAAA: 28 }[url.searchParams.get('type')]
  return Response.json({
    Status: 0,
    Question: [{ name, type }],
    Answer: data ? [{ name, type, TTL: 10, data }] : [],
  })
}

test('AppView service tokens, read-after-write, streamed POST and crawler cooldown', async (t) => {
  const bindings = testBindings({
    ...appView,
    PDS_CRAWLERS: 'https://relay.test',
    PDS_BSKY_APP_VIEW_MAX_CONCURRENT_REQUESTS: '1',
  })
  const plc = plcFixture()
  const requests = []
  const crawls = []
  let indexedRev
  const mf = worker(bindings, {
    outboundService: async (req) => {
      const url = new URL(req.url)
      if (url.hostname === 'plc.test') return plc.outboundService(req)
      if (url.hostname === 'relay.test') {
        crawls.push([url.pathname, await req.json()])
        return Response.json({})
      }
      assert.equal(url.origin, bindings.PDS_BSKY_APP_VIEW_URL)
      requests.push({ url, method: req.method, headers: req.headers, body: await req.text() })
      if (url.pathname.endsWith('getProfile')) {
        return Response.json(
          {
            did: url.searchParams.get('actor'),
            handle: 'alice.test',
            displayName: 'Stale',
            postsCount: 3,
          },
          { headers: { 'atproto-repo-rev': indexedRev, 'content-encoding': 'gzip' } },
        )
      }
      if (url.pathname.endsWith('badRequest')) {
        return Response.json(
          { error: 'CustomError', message: 'invalid payload' },
          {
            status: 400,
            headers: { 'set-cookie': 'ignore=true' },
          },
        )
      }
      return Response.json(
        { ok: true },
        {
          headers: {
            'atproto-content-labelers': 'did:web:labels.test',
            'retry-after': '11',
          },
        },
      )
    },
  })
  t.after(() => mf.dispose())
  const { did, accessJwt: token } = await signup(mf, bindings)
  // The upstream overlay intentionally ignores revisions older than every
  // local record. Use a real revision the simulated AppView has already read.
  const postRecord = await ok(
    rpc(mf, 'com.atproto.repo.createRecord', {
      token,
      body: {
        repo: did,
        collection: 'app.bsky.feed.post',
        record: {
          $type: 'app.bsky.feed.post',
          text: 'Indexed',
          createdAt: new Date().toISOString(),
        },
      },
    }),
  )
  indexedRev = postRecord.commit.rev
  await ok(
    rpc(mf, 'com.atproto.repo.putRecord', {
      token,
      body: {
        repo: did,
        collection: 'app.bsky.actor.profile',
        rkey: 'self',
        record: {
          $type: 'app.bsky.actor.profile',
          displayName: 'Local',
          description: 'Just updated',
        },
      },
    }),
  )
  const profile = await rpc(mf, 'app.bsky.actor.getProfile', { token, params: { actor: did } })
  const data = await ok(profile)
  assert.equal(data.displayName, 'Local')
  assert.equal(data.description, 'Just updated')
  assert.equal(data.postsCount, 3)
  assert.match(profile.headers.get('atproto-upstream-lag'), /^\d+$/)

  const body = { message: 'posted' }
  const post = await rpc(mf, 'app.bsky.fixture.send', {
    token,
    body,
    headers: {
      'atproto-proxy': appView.PDS_BSKY_APP_VIEW_DID + '#bsky_appview',
      'x-atproto-test': 'pass',
      'x-client-secret': 'ignore',
      cookie: 'private=yes',
    },
  })
  assert.deepEqual(await ok(post), { ok: true })
  assert.equal(post.headers.get('atproto-content-labelers'), 'did:web:labels.test')
  assert.equal(post.headers.get('retry-after'), '11')
  assert.equal(requests.length, 2)
  assert.equal(requests[1].method, 'POST')
  assert.deepEqual(JSON.parse(requests[1].body), body)
  assert.equal(requests[1].headers.get('x-atproto-test'), 'pass')
  assert.equal(requests[1].headers.get('x-client-secret'), null)
  assert.equal(requests[1].headers.get('cookie'), null)
  for (const { url, headers } of requests) {
    const jwt = headers.get('authorization')?.replace(/^Bearer /, '')
    assert.notEqual(jwt, token)
    const payload = await verifyJwt(
      jwt,
      appView.PDS_BSKY_APP_VIEW_DID,
      url.pathname.slice('/xrpc/'.length),
      async (iss) => plc.docs.get(iss).verificationMethods.atproto,
    )
    assert.equal(payload.iss, did)
  }

  const error = await rpc(mf, 'app.bsky.fixture.badRequest', { token })
  assert.equal(error.status, 400)
  assert.deepEqual(await error.json(), { error: 'CustomError', message: 'invalid payload' })
  assert.equal(error.headers.get('set-cookie'), null)
  assert.deepEqual(crawls, [['/xrpc/com.atproto.sync.requestCrawl', { hostname: 'localhost' }]])
})

test('handle resolution prefers DNS TXT, checks redirects and retries configured DNS', async (t) => {
  const targets = []
  let backupAttempts = 0
  const did = 'did:plc:abcdefghijklmnopqrstuvwx'
  const mf = worker(
    testBindings({
      PDS_DISABLE_SSRF_PROTECTION: 'false',
      PDS_USE_SYSTEM_DNS_LOOKUP: 'true',
      PDS_HANDLE_BACKUP_NAMESERVERS: 'resolver.fixture.org',
    }),
    {
      outboundService: async (req) => {
        const url = new URL(req.url)
        if (url.hostname === 'cloudflare-dns.com') {
          const name = url.searchParams.get('name')
          const type = url.searchParams.get('type')
          const found =
            name === '_atproto.dns.fixture.org' ||
            (name === '_atproto.backup.fixture.org' && ++backupAttempts > 1)
          const address = name === 'resolver.fixture.org' ? '1.1.1.1' : '8.8.8.8'
          return dnsResponse(url, type === 'A' ? address : found ? '"did=' + did + '"' : null)
        }
        targets.push(url.href)
        if (url.hostname === 'http.fixture.org')
          return Response.redirect('https://next.fixture.org/did')
        if (url.hostname === 'private.fixture.org')
          return Response.redirect('https://127.0.0.1/did')
        if (url.hostname === 'backup.fixture.org') return new Response(null, { status: 404 })
        return new Response(url.hostname === 'next.fixture.org' ? did : 'did:web:other.fixture.org')
      },
    },
  )
  t.after(() => mf.dispose())
  const resolve = (handle) => rpc(mf, 'com.atproto.identity.resolveHandle', { params: { handle } })
  assert.deepEqual(await ok(resolve('dns.fixture.org')), { did })
  assert.deepEqual(await ok(resolve('http.fixture.org')), { did })
  assert.equal((await resolve('private.fixture.org')).status, 400)
  assert.deepEqual(await ok(resolve('backup.fixture.org')), { did })
  assert.equal(backupAttempts, 2)
  assert.ok(targets.includes('https://next.fixture.org/did'))
  assert.ok(!targets.some((target) => target.includes('127.0.0.1')))
})

test('backup TCP DNS handles split frames and validates TXT answers against the question', async () => {
  const id = 132
  const name = '_atproto.account.fixture.org'
  const alias = 'verification.fixture.org'
  const query = (overrides = {}, truncate = false) => {
    const bytes = packet.streamEncode({
      type: 'response',
      id,
      questions: [{ type: 'TXT', name }],
      answers: [
        { type: 'CNAME', name, data: alias },
        { type: 'TXT', name: 'other.fixture.org', data: 'did=ignored' },
        { type: 'TXT', name: alias, data: ['did=did:web:', 'account.fixture.org'] },
      ],
      ...overrides,
    })
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 1))
        controller.enqueue(bytes.subarray(1, 9))
        controller.enqueue(bytes.subarray(9, truncate ? -1 : undefined))
        controller.close()
      },
    })
    return readBackupTxt(stream, id, name)
  }
  assert.deepEqual(await query(), [['did=did:web:', 'account.fixture.org']])
  await assert.rejects(query({ id: 133 }), /Invalid backup DNS response/)
  await assert.rejects(query({ flags: packet.TRUNCATED_RESPONSE }), /Invalid backup DNS response/)
  await assert.rejects(
    query({ questions: [{ type: 'TXT', name: alias }] }),
    /Invalid backup DNS response/,
  )
  await assert.rejects(
    query({ answers: [{ type: 'CNAME', name, data: name }] }),
    /Circular backup DNS response/,
  )
  await assert.rejects(query({}, true), /Incomplete DNS response/)
})

test('internal AppView calls and proxied requests share a sliding-window budget', async (t) => {
  const plc = plcFixture()
  const bindings = testBindings({
    ...appView,
    PDS_BSKY_APP_VIEW_MAX_REQUESTS_PER_SECOND: '1',
    PDS_BSKY_APP_VIEW_MAX_QUEUED_REQUESTS: '0',
  })
  const seen = []
  const mf = worker(bindings, {
    outboundService: async (req) => {
      const url = new URL(req.url)
      if (url.hostname === 'plc.test') return plc.outboundService(req)
      assert.equal(url.origin, appView.PDS_BSKY_APP_VIEW_URL)
      seen.push(url.pathname)
      return Response.json({ did: 'did:web:person.fixture.org' })
    },
  })
  t.after(() => mf.dispose())
  const { accessJwt: token } = await signup(mf, bindings)
  const resolve = () =>
    rpc(mf, 'com.atproto.identity.resolveHandle', { params: { handle: 'person.fixture.org' } })
  assert.equal((await ok(resolve())).did, 'did:web:person.fixture.org')
  for (const response of await Promise.all([
    rpc(mf, 'app.bsky.fixture.test', { token }),
    resolve(),
  ])) {
    assert.equal(response.status, 429, await response.text())
    assert.match(response.headers.get('retry-after'), /^[1-6]$/)
  }
  assert.deepEqual(seen, ['/xrpc/com.atproto.identity.resolveHandle'])
})

test('AppView concurrency slots serve queued requests once and expire abandoned waiters', async (t) => {
  const mf = worker()
  t.after(() => mf.dispose())
  const budget = (await mf.getDurableObjectNamespace('FEDERATION')).getByName('appview')
  const opts = {
    maxRequestsPerSecond: 0,
    maxConcurrentRequests: 1,
    maxQueuedRequests: 1,
    maxQueueMs: 2000,
  }
  const first = await budget.acquire(opts)
  assert.equal(first.ok, true)
  const waiting = budget.acquire(opts)
  const full = await budget.acquire(opts)
  assert.equal(full.ok, false)
  assert.equal(full.reason, 'queue_full')
  assert.equal(full.retryAfterMs, 1000)
  await budget.release(first.id)
  const second = await waiting
  assert.equal(second.ok, true)
  assert.notEqual(second.id, first.id)
  // A stale release must not free the next owner's slot.
  await budget.release(first.id)
  const expired = await budget.acquire({ ...opts, maxQueueMs: 30 })
  assert.equal(expired.ok, false)
  assert.equal(expired.reason, 'queue_timeout')
  assert.equal(expired.retryAfterMs, 1000)
  await budget.release(second.id)
  assert.equal((await budget.acquire(opts)).ok, true)
})

test('DID service resolution, scoped token audience and private DNS answer rejection', async (t) => {
  const plc = plcFixture()
  const bindings = testBindings({
    PDS_DID_PLC_URL: 'https://plc.fixture.org',
    PDS_DISABLE_SSRF_PROTECTION: 'false',
    PDS_PROXY_MAX_RESPONSE_SIZE: '128',
  })
  const service = 'did:web:services.fixture.org'
  const seen = []
  const mf = worker(bindings, {
    outboundService: async (req) => {
      const url = new URL(req.url)
      if (url.hostname === 'cloudflare-dns.com') {
        const name = url.searchParams.get('name')
        const address = name === 'private.fixture.org' ? '192.168.0.1' : '8.8.8.8'
        return dnsResponse(url, url.searchParams.get('type') === 'A' ? address : null)
      }
      if (url.hostname === 'plc.fixture.org') {
        return plc.outboundService(new Request('https://plc.test' + url.pathname, req))
      }
      if (url.hostname === 'services.fixture.org') {
        assert.equal(url.pathname, '/.well-known/did.json')
        return Response.json({
          id: service,
          service: [
            { id: '#api', type: 'Fixture', serviceEndpoint: 'https://api.fixture.org' },
            { id: '#private', type: 'Fixture', serviceEndpoint: 'https://private.fixture.org' },
            { id: '#moved', type: 'Fixture', serviceEndpoint: 'https://moved.fixture.org' },
            { id: '#large', type: 'Fixture', serviceEndpoint: 'https://large.fixture.org' },
          ],
        })
      }
      seen.push({ url, jwt: req.headers.get('authorization')?.slice('Bearer '.length) })
      if (url.hostname === 'moved.fixture.org')
        return Response.redirect('https://other.fixture.org/next', 307)
      if (url.hostname === 'large.fixture.org') {
        return new Response('x'.repeat(129), { headers: { 'content-length': '129' } })
      }
      return Response.json({ result: true })
    },
  })
  t.after(() => mf.dispose())
  const { did, accessJwt: token } = await signup(mf, bindings)
  const send = (id) =>
    rpc(mf, 'org.fixture.getThing', {
      token,
      params: { number: '4' },
      headers: { 'atproto-proxy': service + '#' + id },
    })
  assert.deepEqual(await ok(send('api')), { result: true })
  const blocked = await send('private')
  assert.equal(blocked.status, 502, await blocked.text())
  assert.equal(seen.length, 1)
  assert.equal(seen[0].url.href, 'https://api.fixture.org/xrpc/org.fixture.getThing?number=4')
  const jwt = await verifyJwt(
    seen[0].jwt,
    service,
    'org.fixture.getThing',
    async (iss) => plc.docs.get(iss).verificationMethods.atproto,
  )
  assert.equal(jwt.iss, did)
  const moved = await send('moved')
  assert.equal(moved.status, 307)
  assert.equal(moved.headers.get('location'), null)
  assert.equal((await send('large')).status, 502)
  assert.deepEqual(
    seen.map(({ url }) => url.hostname),
    ['api.fixture.org', 'moved.fixture.org', 'large.fixture.org'],
  )
})

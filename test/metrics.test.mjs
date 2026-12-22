import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { ok, plcFixture, rpc, signup } from './client.mjs'
import { testBindings, worker } from './worker.mjs'

const endpoint = 'http://localhost:8787/_pdsflare/metrics'
const secret = randomBytes(32).toString('hex')

const retrieve = (mf, password = secret, method = 'GET') =>
  mf.dispatchFetch(endpoint, { method, headers: { authorization: 'Bearer ' + password } })

async function scrape(mf, waitFor) {
  const deadline = Date.now() + 3000
  while (true) {
    const response = await retrieve(mf)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('cache-control'), /no-store/)
    assert.match(response.headers.get('content-type'), /^text\/plain; version=0\.0\.4/)
    const text = await response.text()
    if (!waitFor || waitFor.test(text)) return text
    if (Date.now() >= deadline) assert.fail('Missing metric ' + waitFor)
    await delay(40)
  }
}

test('Prometheus endpoint is hidden until a separate secret is configured', async (t) => {
  const mf = worker()
  t.after(() => mf.dispose())
  assert.equal((await retrieve(mf)).status, 404)
})

test('scrapes are authenticated, aggregate PDS events and omit personal data', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pds-metrics-'))
  const bindings = testBindings({
    PDS_METRICS_SECRET: secret,
    PDS_BSKY_APP_VIEW_URL: 'https://appview.test',
    PDS_BSKY_APP_VIEW_DID: 'did:web:appview.test',
    PDS_BSKY_APP_VIEW_MAX_REQUESTS_PER_SECOND: '1',
    PDS_BSKY_APP_VIEW_MAX_QUEUED_REQUESTS: '0',
  })
  const plc = plcFixture()
  const open = () =>
    worker(bindings, {
      resourcePersistencePath: dir,
      outboundService: (req) =>
        new URL(req.url).hostname === 'appview.test'
          ? Response.json({ did: 'did:web:actor.test' })
          : plc.outboundService(req),
    })
  let mf = open()
  t.after(async () => {
    await mf.dispose()
    await rm(dir, { recursive: true, force: true })
  })
  assert.equal((await mf.dispatchFetch(endpoint)).status, 401)
  assert.equal((await retrieve(mf, bindings.PDS_ADMIN_PASSWORD)).status, 401)
  assert.equal((await retrieve(mf, secret, 'POST')).status, 405)

  const { did, accessJwt: token } = await signup(mf, bindings)
  await ok(
    rpc(mf, 'com.atproto.repo.createRecord', {
      token,
      body: {
        repo: did,
        collection: 'app.bsky.feed.post',
        record: {
          $type: 'app.bsky.feed.post',
          text: 'sensitive-record-text',
          createdAt: new Date().toISOString(),
        },
      },
    }),
  )
  const unknown = await mf.dispatchFetch(
    'http://localhost:8787/unknown/alice.test?email=address@fixture.test',
  )
  await unknown.text()
  const resolve = () =>
    rpc(mf, 'com.atproto.identity.resolveHandle', { params: { handle: 'actor.fixture.org' } })
  await ok(resolve())
  assert.equal((await resolve()).status, 429)
  const text = await scrape(mf, /appview_request_limit_rejected_total\{reason="queue_full"\} 1/)
  assert.match(text, /# TYPE pdsflare_database_bytes gauge/)
  assert.match(text, /pdsflare_database_bytes\{role="directory"\} [1-9][0-9]*/)
  assert.match(text, /pdsflare_database_bytes\{role="sequencer"\} [1-9][0-9]*/)
  assert.match(text, /# TYPE account_created_total counter/)
  assert.match(
    text,
    /account_created_total\{deactivated="false",source="com.atproto.server.createAccount"\} 1/,
  )
  assert.match(text, /session_created_total\{source="com.atproto.server.createAccount"\} 1/)
  assert.match(text, /repo_ops_written_total\{kind="global"\} 1/)
  assert.match(text, /appview_request_limit_wait_milliseconds_count 1/)
  assert.match(
    text,
    /http_server_request_duration_seconds_count\{http_response_status_code="429",http_route="\/xrpc\/com.atproto.identity.resolveHandle"\} 1/,
  )
  const latency = text
    .split('\n')
    .filter(
      (line) =>
        line.startsWith('http_server_request_duration_seconds_bucket{') &&
        line.includes('http_route="/xrpc/com.atproto.server.createAccount"'),
    )
  assert.ok(latency.length > 1)
  assert.match(latency.at(-1), /le="\+Inf"\} 1$/)
  let previous = 0
  for (const line of latency) {
    const count = Number(line.split(' ').at(-1))
    assert.ok(previous <= count && count <= 1)
    previous = count
  }
  for (const sensitive of [
    secret,
    bindings.PDS_ADMIN_PASSWORD,
    did,
    token,
    'sensitive-record-text',
    'alice.test',
    'address@fixture.test',
    'actor.fixture.org',
    '/unknown/',
    '/_pdsflare/metrics',
  ]) {
    assert.equal(text.includes(sensitive), false, 'Unexpected identifying data in metrics')
  }

  await mf.dispose()
  mf = open()
  assert.match(
    await scrape(mf),
    /session_created_total\{source="com.atproto.server.createAccount"\} 1/,
  )
})

test('live and replay subscription metrics are collected from the sequencer', async (t) => {
  const bindings = testBindings({ PDS_METRICS_SECRET: secret })
  const mf = worker(bindings, { outboundService: plcFixture().outboundService })
  t.after(() => mf.dispose())
  const connect = async (query = '') => {
    const response = await mf.dispatchFetch(
      'http://localhost:8787/xrpc/com.atproto.sync.subscribeRepos' + query,
      { headers: { upgrade: 'websocket' } },
    )
    assert.equal(response.status, 101)
    response.webSocket.accept()
    return response.webSocket
  }
  const live = await connect()
  await signup(mf, bindings)
  const replay = await connect('?cursor=0')
  const text = await scrape(mf, /subscribe_repos_events_total\{type="identity"\} 2/)
  assert.match(text, /subscribe_repos_subscribers 2/)
  assert.match(text, /subscribe_repos_events_total\{type="commit"\} 2/)
  assert.match(text, /subscribe_repos_events_total\{type="account"\} 2/)
  assert.match(text, /subscribe_repos_events_total\{type="sync"\} 2/)
  live.close(1000, 'done')
  replay.close(1000, 'done')
  await scrape(mf, /subscribe_repos_subscribers 0/)
})

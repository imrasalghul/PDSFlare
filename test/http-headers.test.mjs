import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { native } from './native.mjs'
import { plcFixture } from './client.mjs'
import { worker, testBindings } from './worker.mjs'

test('Express response lengths and negotiated encoding survive the Workers HTTP bridge', async (t) => {
  const b = testBindings({ PDS_SPACES_MIGRATION: 'disabled' })
  const dir = await mkdtemp(join(tmpdir(), 'pdsflare-http-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const plc = plcFixture()
  const baseline = await native(dir, b, plc, { spacesMigration: 'disabled' })
  const mf = worker(b, {
    outboundService: plc.outboundService,
    host: '127.0.0.1',
    unsafeDirectSockets: [{ host: '127.0.0.1', port: 0 }],
  })
  const endpoint = await mf.unsafeGetDirectURL()
  t.after(() => Promise.all([baseline.dispose(), mf.dispose()]))
  for (const path of [
    '/xrpc/_health',
    '/xrpc/com.atproto.server.describeServer',
    '/xrpc/com.atproto.repo.getRecord',
    '/.well-known/oauth-authorization-server',
  ]) {
    for (const encoding of ['identity', 'gzip']) {
      const measure = async (server) => {
        const response = await server(path, {
          headers: { 'accept-encoding': encoding },
        })
        const bytes = await response.arrayBuffer()
        return {
          status: response.status,
          length: response.headers.get('content-length'),
          encoding: response.headers.get('content-encoding'),
          bytes: bytes.byteLength,
        }
      }
      const expected = await measure((path, init) =>
        baseline.dispatchFetch('http://localhost:8787' + path, init),
      )
      const result = await measure((path, init) => fetch(new URL(path, endpoint), init))
      assert.deepEqual(result, expected, path + ' ' + encoding)
    }
  }
})

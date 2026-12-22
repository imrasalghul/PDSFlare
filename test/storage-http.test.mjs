import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { cidForRawBytes, cidForRawHash } from '@atproto/lex-data'
import { ok, plcFixture, rpc, signup } from './client.mjs'
import { testBindings, worker } from './worker.mjs'

async function body(response) {
  const res = await response
  if (res.status !== 200) assert.fail(await res.text())
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
  assert.match(res.headers.get('content-disposition'), /^attachment;/)
  assert.match(res.headers.get('content-security-policy'), /sandbox/)
  return Buffer.from(await res.arrayBuffer())
}

async function unavailable(response, code = 'BlobNotFound') {
  const res = await response
  const err = await res.json()
  assert.equal(res.status, 400, JSON.stringify(err))
  assert.equal(err.error, code)
}

test('HTTP / stream 300 MiB through the local Worker and reject one extra byte', async (t) => {
  // Exercise the upstream service limit directly in workerd. A zone's
  // independent edge request limit is outside this local test.
  const limit = 314_572_800
  const bindings = testBindings({ PDS_BLOB_UPLOAD_LIMIT: String(limit) })
  const mf = worker(bindings, { outboundService: plcFixture().outboundService })
  t.after(() => mf.dispose())
  const { did, accessJwt: token } = await signup(mf, bindings)
  const bucket = await mf.getR2Bucket('BLOBS')
  const tmp = async () => (await bucket.list({ prefix: 'tmp/' + did + '/' })).objects
  const upload = async (bytes) => {
    let sent = 0
    const hash = createHash('sha256')
    const body = new ReadableStream({
      pull(controller) {
        if (sent === bytes) return controller.close()
        const chunk = Buffer.alloc(Math.min(524288, bytes - sent), (sent / 524288) % 251)
        hash.update(chunk)
        sent += chunk.length
        controller.enqueue(chunk)
      },
    })
    // Deliberately omit Content-Length so the decoder must enforce the
    // limit on the actual stream, including the final byte.
    const response = await mf.dispatchFetch(
      'http://localhost:8787/xrpc/com.atproto.repo.uploadBlob',
      {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', authorization: 'Bearer ' + token },
        body,
        duplex: 'half',
      },
    )
    assert.equal(sent, bytes)
    return { response, cid: cidForRawHash(hash.digest()).toString() }
  }
  const { response, cid } = await upload(limit)
  const { blob } = await ok(response)
  assert.equal(blob.size, limit)
  assert.equal(blob.ref.$link, cid)
  const [pending] = await tmp()
  assert.equal(pending.size, limit)
  const get = () =>
    rpc(mf, 'com.atproto.sync.getBlob', {
      params: { did, cid },
      headers: { 'accept-encoding': 'identity' },
    })
  await unavailable(get())
  const collection = 'com.example.large'
  await ok(
    rpc(mf, 'com.atproto.repo.createRecord', {
      token,
      body: {
        repo: did,
        validate: false,
        collection,
        rkey: 'large',
        record: { $type: collection, blob },
      },
    }),
  )
  const download = await get()
  assert.equal(download.status, 200)
  assert.equal(download.headers.get('content-length'), String(limit))
  const hash = createHash('sha256')
  let received = 0
  for await (const chunk of download.body) {
    hash.update(chunk)
    received += chunk.length
  }
  assert.equal(received, limit)
  assert.equal(cidForRawHash(hash.digest()).toString(), cid)
  const rejected = await upload(limit + 1)
  const error = await rejected.response.text()
  assert.equal(rejected.response.status, 413, error)
  assert.equal(JSON.parse(error).error, 'PayloadTooLarge')
  assert.equal((await tmp()).length, 0)
  assert.equal(await bucket.head('blocks/' + did + '/' + rejected.cid), null)
  const db = (await mf.getDurableObjectNamespace('DB')).getByName('actor:' + did)
  const { rows } = await db.query([{ sql: 'SELECT cid, size, tempKey FROM blob', args: [] }])
  assert.deepEqual(rows, [{ cid, size: limit, tempKey: null }])
})

test('HTTP / apply upload limits to Content-Length and decoded gzip bytes', async (t) => {
  const limit = 1024 * 1024
  const bindings = testBindings({ PDS_BLOB_UPLOAD_LIMIT: String(limit) })
  const mf = worker(bindings, { outboundService: plcFixture().outboundService })
  t.after(() => mf.dispose())
  const { accessJwt: token } = await signup(mf, bindings)
  const upload = (payload, compressed = false) =>
    rpc(mf, 'com.atproto.repo.uploadBlob', {
      token,
      body: compressed ? gzipSync(payload) : payload,
      headers: compressed ? { 'content-encoding': 'gzip' } : {},
    })
  for (const compressed of [false, true]) {
    const rejected = await upload(Buffer.alloc(limit + 1), compressed)
    assert.equal(rejected.status, 413)
    assert.equal((await rejected.json()).error, 'PayloadTooLarge')
  }
  const payload = Buffer.alloc(limit)
  const { blob } = await ok(upload(payload, true))
  assert.equal(blob.size, limit)
  assert.equal(blob.ref.$link, (await cidForRawBytes(payload)).toString())
})

test('HTTP / shared public and Spaces blobs respect visibility and survive public deletion', async (t) => {
  const bindings = testBindings()
  const mf = worker(bindings, { outboundService: plcFixture().outboundService })
  t.after(() => mf.dispose())
  const { did, accessJwt: token } = await signup(mf, bindings)
  const payload = randomBytes(6 * 1024 * 1024 + 11)
  const cid = (await cidForRawBytes(payload)).toString()
  const { blob } = await ok(rpc(mf, 'com.atproto.repo.uploadBlob', { token, body: payload }))
  assert.equal(blob.size, payload.length)
  assert.equal(blob.ref.$link, cid)
  const publicBlob = (method = 'GET') =>
    rpc(mf, 'com.atproto.sync.getBlob', { method, params: { did, cid } })
  await unavailable(publicBlob())
  const { space } = await ok(
    rpc(mf, 'com.atproto.space.createSpace', {
      token,
      body: { spaceType: 'com.example.group', policy: { $type: 'com.atproto.memberspace.policy' } },
    }),
  )
  const spaceBlob = (auth = token) =>
    rpc(mf, 'com.atproto.space.getBlob', {
      token: auth,
      params: { repo: did, space, cid },
    })
  await unavailable(spaceBlob())
  const id = { repo: did, collection: 'com.example.photo', rkey: 'photo' }
  const create = { ...id, record: { $type: id.collection, image: blob }, validate: false }
  await ok(rpc(mf, 'com.atproto.space.createRecord', { token, body: { ...create, space } }))
  await unavailable(publicBlob())
  const denied = await spaceBlob(null)
  assert.equal(denied.status, 401)
  await denied.text()
  assert.deepEqual(await body(spaceBlob()), payload)
  await ok(rpc(mf, 'com.atproto.repo.createRecord', { token, body: create }))
  const head = await publicBlob('HEAD')
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-length'), String(payload.length))
  assert.equal(await head.text(), '')
  assert.deepEqual(await body(publicBlob()), payload)
  const takedown = (applied) =>
    ok(
      rpc(mf, 'com.atproto.admin.updateSubjectStatus', {
        admin: bindings.PDS_ADMIN_PASSWORD,
        body: {
          subject: { $type: 'com.atproto.admin.defs#repoBlobRef', did, cid },
          takedown: { applied },
        },
      }),
    )
  await takedown(true)
  await unavailable(publicBlob(), 'InvalidRequest')
  await unavailable(spaceBlob(), 'InvalidRequest')
  await unavailable(
    rpc(mf, 'com.atproto.repo.uploadBlob', { token, body: payload }),
    'InvalidRequest',
  )
  await takedown(false)
  assert.deepEqual(await body(publicBlob()), payload)
  await ok(rpc(mf, 'com.atproto.repo.deleteRecord', { token, body: id }))
  await unavailable(publicBlob())
  assert.deepEqual(await body(spaceBlob()), payload)
  await ok(rpc(mf, 'com.atproto.space.deleteRecord', { token, body: { ...id, space } }))
  await unavailable(spaceBlob())
})

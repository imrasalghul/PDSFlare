import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import test from 'node:test'
import { readCar } from '@atproto/repo'
import { verifyJwt } from '@atproto/xrpc-server'
import { withMail } from './auth-mail.mjs'
import { ok, rpc, signup } from './client.mjs'
import { testBindings, worker } from './worker.mjs'

const server = 'com.atproto.server.'
const identity = 'com.atproto.identity.'
const repo = 'com.atproto.repo.'
const sync = 'com.atproto.sync.'
const appView = {
  PDS_BSKY_APP_VIEW_URL: 'https://view.test',
  PDS_BSKY_APP_VIEW_DID: 'did:web:view.test',
}

// Like the pinned PDS account-migration suite, use two independent PDSes
// sharing only a PLC directory. All account data travels through public XRPC.
test('transfer an existing DID, CAR, blobs and preferences between independent Workers', async (t) => {
  const { mf: old, bindings, plc, code } = await withMail(t, appView)
  const target = testBindings({
    ...appView,
    PDS_HOSTNAME: 'destination.test',
    PDS_SPACES_MIGRATION: 'complete',
    PDS_LOCAL_DIAGNOSTICS: 'false',
  })
  const next = worker(target, { outboundService: plc.outboundService })
  t.after(() => next.dispose())
  const user = await signup(old, bindings)
  const { did, accessJwt: source } = user
  const preferences = [{ $type: 'app.bsky.actor.defs#adultContentPref', enabled: false }]
  await ok(rpc(old, 'app.bsky.actor.putPreferences', { token: source, body: { preferences } }))
  const media = []
  const files = new Map()
  for (const size of [128, 8192, 128 * 1024]) {
    const body = randomBytes(size)
    const { blob } = await ok(rpc(old, repo + 'uploadBlob', { token: source, body }))
    files.set(blob.ref.$link, body)
    media.push(blob)
  }
  const collection = 'com.example.entry'
  const writes = Array.from({ length: 103 }, (_, i) => ({
    $type: repo + 'applyWrites#create',
    collection,
    rkey: 'post-' + i,
    value: {
      $type: collection,
      text: 'Test post ' + i,
      media: [[media[0]], [media[0], media[1]], [media[2]]][i] ?? [],
    },
  }))
  await ok(
    rpc(old, repo + 'applyWrites', { token: source, body: { repo: did, writes, validate: false } }),
  )
  const read = (mf) =>
    ok(rpc(mf, repo + 'getRecord', { params: { repo: did, collection, rkey: 'post-1' } }))
  const before = await read(old)

  const { did: aud } = await ok(rpc(next, server + 'describeServer'))
  assert.equal(aud, 'did:web:destination.test')
  const lxm = server + 'createAccount'
  const { token: service } = await ok(
    rpc(old, server + 'getServiceAuth', {
      token: source,
      params: { aud, lxm },
    }),
  )
  const original = plc.docs.get(did)
  assert.equal(
    (await verifyJwt(service, aud, lxm, async () => original.verificationMethods.atproto)).iss,
    did,
  )
  const { code: inviteCode } = await ok(
    rpc(next, server + 'createInviteCode', {
      admin: target.PDS_ADMIN_PASSWORD,
      body: { useCount: 1 },
    }),
  )
  const handle = 'alice.destination.test'
  const email = user.handle + '@example.com'
  const password = randomUUID()
  const account = { did, handle, email, password, inviteCode }
  const unauthenticated = await rpc(next, lxm, { body: account })
  assert.equal(unauthenticated.status, 401)
  await unauthenticated.text()
  const created = await ok(rpc(next, lxm, { token: service, body: account }))
  assert.equal(created.did, did)
  const { accessJwt: token } = await ok(
    rpc(next, server + 'createSession', {
      body: { identifier: handle, password },
    }),
  )
  const status = () => ok(rpc(next, server + 'checkAccountStatus', { token }))
  const inactive = { activated: false, validDid: false, privateStateValues: 0 }
  assert.partialDeepStrictEqual(await status(), {
    ...inactive,
    repoBlocks: 2,
    indexedRecords: 0,
    expectedBlobs: 0,
    importedBlobs: 0,
  })
  const exported = await rpc(old, sync + 'getRepo', { params: { did } })
  assert.equal(exported.status, 200)
  const car = new Uint8Array(await exported.arrayBuffer())
  const { blocks, roots } = await readCar(car)
  await ok(
    rpc(next, repo + 'importRepo', {
      token,
      body: car,
      headers: { 'content-type': 'application/vnd.ipld.car' },
    }),
  )
  assert.partialDeepStrictEqual(await status(), {
    ...inactive,
    repoBlocks: blocks.size,
    repoCommit: roots[0].toString(),
    indexedRecords: 103,
    expectedBlobs: 3,
    importedBlobs: 0,
  })
  const missing = async () => (await ok(rpc(next, repo + 'listMissingBlobs', { token }))).blobs
  assert.deepEqual((await missing()).map((item) => item.cid).sort(), [...files.keys()].sort())
  const copied = new Set()
  let cursor
  do {
    const page = await ok(
      rpc(old, sync + 'listBlobs', {
        params: { did, limit: 2, ...(cursor && { cursor }) },
      }),
    )
    for (const cid of page.cids) {
      const data = await rpc(old, sync + 'getBlob', { params: { did, cid } })
      assert.equal(data.status, 200)
      const body = Buffer.from(await data.arrayBuffer())
      assert.deepEqual(body, files.get(cid))
      const { blob } = await ok(
        rpc(next, repo + 'uploadBlob', {
          token,
          body,
          headers: { 'content-type': data.headers.get('content-type') },
        }),
      )
      assert.equal(blob.ref.$link, cid)
      assert.equal(copied.has(cid), false)
      copied.add(cid)
    }
    cursor = page.cursor
  } while (cursor)
  assert.equal(copied.size, 3)
  assert.deepEqual(await missing(), [])
  assert.partialDeepStrictEqual(await status(), { ...inactive, expectedBlobs: 3, importedBlobs: 3 })
  const prefs = await ok(rpc(old, 'app.bsky.actor.getPreferences', { token: source }))
  await ok(rpc(next, 'app.bsky.actor.putPreferences', { token, body: prefs }))

  const credentials = await ok(rpc(next, identity + 'getRecommendedDidCredentials', { token }))
  assert.equal(credentials.services.atproto_pds.endpoint, 'https://destination.test')
  for (const key of ['atproto', 'atproto_kem']) {
    assert.ok(credentials.verificationMethods[key])
    assert.notEqual(credentials.verificationMethods[key], original.verificationMethods[key])
  }
  const sign = async (credentials) => {
    await ok(rpc(old, identity + 'requestPlcOperationSignature', { token: source, method: 'POST' }))
    return ok(
      rpc(old, identity + 'signPlcOperation', {
        token: source,
        body: {
          ...credentials,
          token: await code('PLC update', email),
        },
      }),
    )
  }
  const submit = (body) => rpc(next, identity + 'submitPlcOperation', { token, body })
  const withoutKem = await sign({
    ...credentials,
    verificationMethods: { atproto: credentials.verificationMethods.atproto },
  })
  const refused = await submit(withoutKem)
  assert.equal((await refused.json()).error, 'IncorrectKemKey')
  assert.equal(plc.docs.get(did), original)
  await ok(submit(await sign(credentials)))
  assert.deepEqual(plc.docs.get(did).verificationMethods, credentials.verificationMethods)
  await ok(rpc(next, server + 'activateAccount', { token, method: 'POST' }))
  assert.partialDeepStrictEqual(await status(), {
    activated: true,
    validDid: true,
    indexedRecords: 103,
    expectedBlobs: 3,
    importedBlobs: 3,
  })
  await ok(rpc(old, server + 'deactivateAccount', { token: source, body: {} }))
  const retired = await ok(rpc(old, server + 'checkAccountStatus', { token: source }))
  assert.partialDeepStrictEqual(retired, { activated: false, validDid: false })
  assert.deepEqual(await read(next), before)
  assert.deepEqual(await ok(rpc(next, 'app.bsky.actor.getPreferences', { token })), { preferences })
  for (const [cid, bytes] of files) {
    const result = await rpc(next, sync + 'getBlob', { params: { did, cid } })
    assert.deepEqual(Buffer.from(await result.arrayBuffer()), bytes)
  }
  await ok(
    rpc(next, repo + 'createRecord', {
      token,
      body: {
        repo: did,
        collection,
        record: { $type: collection, text: 'After the move' },
        validate: false,
      },
    }),
  )
  assert.equal((await status()).indexedRecords, 104)
})

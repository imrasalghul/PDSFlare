import { Secp256k1Keypair } from '@atproto/crypto'
import { TID } from '@atproto/common'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { verifyJwt } from '@atproto/xrpc-server'
import { readCar, verifyRecords, verifyRepoCar } from '@atproto/repo'
import { parseCid } from '@atproto/lex-data'
import { testBindings, worker } from './worker.mjs'
import { plcFixture, signup, rpc, ok } from './client.mjs'
import { native } from './native.mjs'

async function scenario(t, kind, service) {
  const plc = plcFixture()
  const bindings = testBindings()
  let proxy
  let endpoint = 'https://app.test'
  if (kind === 'native' && service) {
    proxy = createServer(async (req, res) => {
      const body = []
      for await (const chunk of req) body.push(chunk)
      try {
        const reply = await service(
          new Request(endpoint + req.url, {
            method: req.method,
            headers: req.headers,
            body: body.length ? Buffer.concat(body) : undefined,
          }),
        )
        res.writeHead(reply.status, Object.fromEntries(reply.headers))
        res.end(Buffer.from(await reply.arrayBuffer()))
      } catch (e) {
        res.writeHead(500).end(e.message)
      }
    })
    await once(proxy.listen(0, '127.0.0.1'), 'listening')
    endpoint = 'http://localhost:' + proxy.address().port
    t.after(() => {
      proxy.closeAllConnections()
      proxy.close()
    })
  }
  const bskyAppViewDid = 'did:web:app.test'
  const reportServiceDid = 'did:web:report.test'
  const overrides = service
    ? { bskyAppViewUrl: endpoint, bskyAppViewDid, reportServiceUrl: endpoint, reportServiceDid }
    : {}
  if (service)
    Object.assign(bindings, {
      PDS_BSKY_APP_VIEW_URL: endpoint,
      PDS_BSKY_APP_VIEW_DID: bskyAppViewDid,
      PDS_REPORT_SERVICE_URL: endpoint,
      PDS_REPORT_SERVICE_DID: reportServiceDid,
    })
  const dir = await mkdtemp(join(tmpdir(), 'pds-routes-'))
  let instance =
    kind === 'native'
      ? await native(dir, bindings, plc, overrides)
      : worker(bindings, {
          resourcePersistencePath: join(dir, 'state'),
          outboundService: (req) =>
            service && new URL(req.url).origin === endpoint
              ? service(req)
              : plc.outboundService(req),
        })
  t.after(async () => {
    await instance.dispose()
    await rm(dir, { recursive: true, force: true })
  })
  const { did, accessJwt: token, handle } = await signup(instance, bindings)
  const admin = bindings.PDS_ADMIN_PASSWORD
  const api = (name, arguments_) => rpc(instance, name, arguments_)
  const signer = plc.docs.get(did).verificationMethods.atproto
  const restartWithEntryway = async () => {
    await instance.dispose()
    const key = await Secp256k1Keypair.create()
    const entrywayUrl = 'https://entry.test',
      entrywayDid = 'did:web:entry.test'
    const entrywayJwtVerifyKeyK256PublicKeyHex = key.publicKeyStr('hex'),
      entrywayPlcRotationKey = key.did()
    instance =
      kind === 'native'
        ? await native(dir, bindings, plc, {
            entrywayUrl,
            entrywayDid,
            entrywayJwtVerifyKeyK256PublicKeyHex,
            entrywayPlcRotationKey,
            entrywayRequireServiceAuth: false,
          })
        : worker(
            {
              ...bindings,
              PDS_ENTRYWAY_URL: entrywayUrl,
              PDS_ENTRYWAY_DID: entrywayDid,
              PDS_ENTRYWAY_JWT_VERIFY_KEY_K256_PUBLIC_KEY_HEX: entrywayJwtVerifyKeyK256PublicKeyHex,
              PDS_ENTRYWAY_PLC_ROTATION_KEY: entrywayPlcRotationKey,
              PDS_ENTRYWAY_REQUIRE_SERVICE_AUTH: 'false',
            },
            { resourcePersistencePath: join(dir, 'state'), outboundService: plc.outboundService },
          )
  }
  return {
    api,
    did,
    token,
    handle,
    signer,
    admin,
    instance,
    bindings,
    plc,
    bskyAppViewDid,
    reportServiceDid,
    restartWithEntryway,
  }
}

for (const kind of ['native', 'worker']) {
  test(
    kind + ' / public record proofs, legacy sync methods and administrative Spaces progress',
    async (t) => {
      const { api, did, token, handle, signer, admin, plc, restartWithEntryway } = await scenario(
        t,
        kind,
      )
      const collection = 'app.bsky.feed.post',
        rkey = TID.nextStr()
      const record = { $type: collection, text: 'Proof', createdAt: new Date().toISOString() }
      const post = await ok(
        api('com.atproto.repo.createRecord', {
          token,
          body: { repo: did, collection, rkey, record },
        }),
      )
      const des = await ok(api('com.atproto.repo.describeRepo', { params: { repo: handle } }))
      assert.equal(des.did, did)
      assert.ok(des.collections.includes(collection))
      assert.equal(des.handleIsCorrect, true)
      const list = await ok(
        api('com.atproto.repo.listRecords', { params: { repo: did, collection } }),
      )
      assert.equal(list.records[0].cid, post.cid)
      const { root } = await ok(api('com.atproto.sync.getHead', { params: { did } }))
      assert.equal(root, post.commit.cid)
      const car = async (method, params) => {
        const r = await api('com.atproto.sync.' + method, { params: { did, ...params } })
        assert.equal(r.status, 200)
        assert.match(r.headers.get('content-type'), /application\/vnd.ipld.car/)
        return new Uint8Array(await r.arrayBuffer())
      }
      const checkout = await verifyRepoCar(await car('getCheckout'), did, signer)
      assert.equal(checkout.creates.length, 1)
      const records = await verifyRecords(await car('getRecord', { collection, rkey }), did, signer)
      assert.equal(records.length, 1)
      assert.equal(records[0].rkey, rkey)
      const { blocks } = await readCar(await car('getBlocks', { cids: [root, post.cid] }))
      for (const cid of [root, post.cid]) assert.ok(blocks.has(parseCid(cid)))
      assert.deepEqual(await ok(api('com.atproto.temp.checkSignupQueue', { token })), {
        activated: true,
      })
      const progress = (action, body = { did }) =>
        ok(api('internal.pds.' + action + 'SpacesMigration', { admin, body }))
      await restartWithEntryway()
      assert.deepEqual(await progress('prepare'), {
        signingKey: signer,
        kemKey: plc.docs.get(did).verificationMethods.atproto_kem,
      })
      const checked = await progress('check')
      assert.equal(checked.kemPublished, true)
      assert.equal(checked.storeMigrated, true)
      assert.deepEqual(await progress('complete'), {})
      const dry = await progress('recount', {})
      assert.equal(dry.fixed, false)
      assert.deepEqual(dry.recounted, dry.stored)
      assert.equal(dry.stored.keysPublished, 1)
      assert.deepEqual(await progress('recount', { fix: true }), { ...dry, fixed: true })
    },
  )

  test(
    kind + ' / signed Space credential revocation persists the full 100-item batch',
    async (t) => {
      const { api, did, token, instance, bindings } = await scenario(t, kind)
      const { did: aud } = await signup(instance, bindings, 'bob.test')
      const { space } = await ok(
        api('com.atproto.space.createSpace', {
          token,
          body: {
            spaceType: 'com.example.readers',
            policy: { $type: 'com.atproto.memberspace.policy' },
          },
        }),
      )
      const lxm = 'com.atproto.space.notifyCredentialsRevoked'
      const { token: service } = await ok(
        api('com.atproto.server.getServiceAuth', { params: { aud, lxm }, token }),
      )
      const credentials = Array.from({ length: 100 }, (_, i) => 'fixture-' + i)
      await ok(api(lxm, { token: service, body: { space, credentials } }))
      if (kind === 'worker') {
        const directory = (await instance.getDurableObjectNamespace('DB')).getByName('directory')
        const result = await directory.query([
          { sql: 'select jti from revoked_space_credential where space=?', args: [space] },
        ])
        assert.deepEqual(result.rows.map((row) => row.jti).sort(), credentials.sort())
      } else
        for (const jti of credentials)
          assert.ok(await instance.pds.ctx.accountManager.isSpaceCredentialRevoked(space, jti))
      assert.ok(space.includes(did))
    },
  )

  test(
    kind +
      ' / authenticated AppView feeds, notifications and moderation with bounded service audiences',
    async (t) => {
      const calls = []
      const fixture = async (req) => {
        const url = new URL(req.url)
        const method = url.pathname.split('/').at(-1)
        const body = req.method === 'POST' ? await req.json() : undefined
        calls.push({
          method,
          body,
          token: req.headers.get('authorization')?.replace(/^Bearer /, ''),
        })
        if (method === 'com.atproto.repo.getRecord')
          return Response.json({
            uri: generator,
            cid: post.cid,
            value: { $type: 'app.bsky.feed.generator', did: feedDid },
          })
        if (method === 'app.bsky.actor.getProfiles')
          return Response.json({ profiles: [{ did, handle }] })
        if (method === 'app.bsky.feed.getPostThread')
          return Response.json({
            thread: { $type: 'app.bsky.feed.defs#notFoundPost', notFound: true, uri: post.uri },
          })
        if (method.startsWith('app.bsky.feed.'))
          return Response.json({ feed: [], cursor: 'read-next' })
        if (method.startsWith('app.bsky.notification.')) return new Response(null)
        if (method === 'com.atproto.moderation.createReport')
          return Response.json({
            ...body,
            id: 3,
            reportedBy: did,
            createdAt: new Date().toISOString(),
          })
        throw new Error('Unexpected service call ' + method)
      }
      const { api, did, token, signer, handle, bskyAppViewDid, reportServiceDid } = await scenario(
        t,
        kind,
        fixture,
      )
      const generator = 'at://' + did + '/app.bsky.feed.generator/fixture'
      const feedDid = 'did:web:generator.test'
      const collection = 'app.bsky.feed.post'
      const post = await ok(
        api('com.atproto.repo.createRecord', {
          token,
          body: {
            repo: did,
            collection,
            record: { $type: collection, text: 'example', createdAt: new Date().toISOString() },
          },
        }),
      )
      const get = (method, params) => ok(api('app.bsky.' + method, { token, params }))
      assert.deepEqual(await get('actor.getProfiles', { actors: [did] }), {
        profiles: [{ did, handle }],
      })
      for (const [name, params] of [
        ['getActorLikes', { actor: did }],
        ['getAuthorFeed', { actor: did }],
        ['getTimeline', {}],
        ['getFeed', { feed: generator }],
      ]) {
        assert.deepEqual(await get('feed.' + name, params), { feed: [], cursor: 'read-next' })
      }
      assert.equal((await get('feed.getPostThread', { uri: post.uri })).thread.uri, post.uri)
      const registration = {
        serviceDid: bskyAppViewDid,
        token: 'fixture',
        platform: 'ios',
        appId: 'test.example',
      }
      for (const action of ['registerPush', 'unregisterPush']) {
        await ok(api('app.bsky.notification.' + action, { token, body: registration }))
        assert.deepEqual(calls.at(-1).body, registration)
      }
      const body = {
        subject: { $type: 'com.atproto.admin.defs#repoRef', did },
        reasonType: 'com.atproto.moderation.defs#reasonSpam',
        reason: 'fixture',
      }
      const report = await ok(api('com.atproto.moderation.createReport', { token, body }))
      assert.equal(report.reportedBy, did)
      assert.deepEqual(calls.at(-1).body, body)
      assert.equal(calls.length, 10)
      for (const call of calls) {
        if (call.method === 'com.atproto.repo.getRecord') continue
        const aud = call.method.endsWith('createReport')
          ? reportServiceDid
          : call.method.endsWith('getFeed')
            ? feedDid
            : bskyAppViewDid
        assert.notEqual(call.token, token)
        const payload = await verifyJwt(
          call.token,
          aud,
          call.method.endsWith('getFeed') ? 'app.bsky.feed.getFeedSkeleton' : call.method,
          async () => signer,
        )
        assert.equal(payload.iss, did)
      }
    },
  )
}

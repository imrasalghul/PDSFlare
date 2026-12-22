import assert from 'node:assert/strict'
import { randomUUID, scryptSync } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Secp256k1Keypair } from '@atproto/crypto'
import { createServiceJwt } from '@atproto/xrpc-server'
import { createOp } from '@did-plc/lib'
import { SignJWT, exportJWK, generateKeyPair, jwtVerify } from 'jose'
import { ok, plcFixture, rpc, signup } from './client.mjs'
import { testBindings, worker } from './worker.mjs'

const origin = 'http://localhost:8787'
const service = 'did:web:localhost'

test('replay checks and fixed-window counters serialize and survive a Worker restart', async (t) => {
  const resourcePersistencePath = await mkdtemp(join(tmpdir(), 'pds-auth-'))
  t.after(() => rm(resourcePersistencePath, { recursive: true, force: true }))
  const bindings = testBindings()
  const open = () => worker(bindings, { resourcePersistencePath })
  const shard = async (mf) => (await mf.getDurableObjectNamespace('AUTH')).getByName('auth-v1:aa')
  const before = open()
  try {
    const store = await shard(before)
    const results = await Promise.all(
      Array.from({ length: 8 }, () => store.unique('nonce', 60_000)),
    )
    assert.equal(results.filter(Boolean).length, 1)
    const counters = await Promise.all(
      Array.from({ length: 5 }, () => store.consume('limit', 2, 60_000)),
    )
    assert.deepEqual(
      counters.map((v) => v.consumed).sort((a, b) => a - b),
      [2, 4, 6, 8, 10],
    )
    assert.equal(counters.filter((v) => v.first).length, 1)
  } finally {
    await before.dispose()
  }
  const after = open()
  t.after(() => after.dispose())
  const store = await shard(after)
  assert.equal(await store.unique('nonce', 60_000), false)
  const counter = await store.consume('limit', 1, 60_000)
  assert.equal(counter.consumed, 11)
  assert.ok(counter.remainingMs > 0 && counter.remainingMs < 60_000)
  assert.equal(await store.reset('limit'), true)
  assert.equal((await store.consume('limit', 1, 10)).first, true)
  assert.equal(await store.unique('short-lived', 10), true)
  await sleep(25)
  assert.equal((await store.consume('limit', 1, 10)).consumed, 1)
  assert.equal(await store.unique('short-lived', 10), true)
})

test('PDS password hashes and JWTs interoperate with Node and app password revocation invalidates refresh', async (t) => {
  const bindings = testBindings({
    PDS_LOCAL_DIAGNOSTICS: 'false',
    PDS_ENABLE_DID_DOC_WITH_SESSION: 'true',
  })
  const mf = worker(bindings, { outboundService: plcFixture().outboundService })
  t.after(() => mf.dispose())
  const password = randomUUID()
  const user = await signup(mf, bindings, 'alba.test', password)
  const db = (await mf.getDurableObjectNamespace('DB')).getByName('directory')
  const { rows } = await db.query([
    {
      sql: 'SELECT passwordScrypt FROM account WHERE did = ?',
      args: [user.did],
    },
  ])
  const [salt, hash] = rows[0].passwordScrypt.split(':')
  assert.equal(salt.length, 32)
  assert.equal(hash, scryptSync(password, salt, 64).toString('hex'))
  const verify = (token, typ) =>
    jwtVerify(token, Buffer.from(bindings.PDS_JWT_SECRET), {
      algorithms: ['HS256'],
      typ,
      audience: service,
      subject: user.did,
    })
  await verify(user.accessJwt, 'at+jwt')
  await verify(user.refreshJwt, 'refresh+jwt')
  const session = await ok(
    rpc(mf, 'com.atproto.server.createSession', {
      body: { identifier: user.handle, password },
    }),
  )
  assert.equal(session.didDoc.id, user.did)
  const name = 'Tablet'
  const app = await ok(
    rpc(mf, 'com.atproto.server.createAppPassword', {
      token: session.accessJwt,
      body: { name },
    }),
  )
  const login = await ok(
    rpc(mf, 'com.atproto.server.createSession', {
      body: { identifier: user.handle, password: app.password },
    }),
  )
  const refresh = (token) => rpc(mf, 'com.atproto.server.refreshSession', { method: 'POST', token })
  const rotated = await ok(refresh(login.refreshJwt))
  assert.deepEqual(rotated.didDoc, session.didDoc)
  const { payload } = await verify(rotated.accessJwt, 'at+jwt')
  assert.equal(payload.scope, 'com.atproto.appPass')
  const forbidden = await rpc(mf, 'com.atproto.server.createAppPassword', {
    token: rotated.accessJwt,
    body: { name: 'another' },
  })
  assert.equal((await forbidden.json()).error, 'InvalidToken')
  const elevated = await ok(
    rpc(mf, 'com.atproto.server.createAppPassword', {
      token: session.accessJwt,
      body: { name: 'Chat', privileged: true },
    }),
  )
  const other = await ok(
    rpc(mf, 'com.atproto.server.createSession', {
      body: { identifier: user.handle, password: elevated.password },
    }),
  )
  const active = await ok(refresh(other.refreshJwt))
  assert.equal(
    (await verify(active.accessJwt, 'at+jwt')).payload.scope,
    'com.atproto.appPassPrivileged',
  )
  const { passwords } = await ok(
    rpc(mf, 'com.atproto.server.listAppPasswords', { token: active.accessJwt }),
  )
  assert.deepEqual(passwords.map((p) => p.name).sort(), ['Chat', 'Tablet'])
  assert.ok(passwords.every((p) => !('password' in p)))
  for (const lxm of ['com.atproto.server.createAccount', 'chat.bsky.convo.listConvos']) {
    const issue = (token) =>
      rpc(mf, 'com.atproto.server.getServiceAuth', {
        token,
        params: { aud: service, lxm },
      })
    const denied = await issue(rotated.accessJwt)
    assert.match((await denied.json()).message, /insufficient access/)
    assert.ok((await ok(issue(active.accessJwt))).token)
  }
  await ok(
    rpc(mf, 'com.atproto.server.revokeAppPassword', { token: session.accessJwt, body: { name } }),
  )
  assert.equal((await (await refresh(rotated.refreshJwt)).json()).error, 'ExpiredToken')
  await ok(
    rpc(mf, 'com.atproto.server.deleteSession', { token: session.refreshJwt, method: 'POST' }),
  )
  assert.equal((await (await refresh(session.refreshJwt)).json()).error, 'ExpiredToken')
})

test('Entryway protects migrations and authenticates ES256K refresh tokens and relay metadata', async (t) => {
  const issuer = 'https://entryway.test'
  const iss = 'did:web:entryway.test'
  const user = { handle: 'migrating.test', did: 'did:plc:abcdefghijklmnopqrstuvwx' }
  const { privateKey } = await generateKeyPair('ES256K')
  const jwk = await exportJWK(privateKey)
  const keypair = await Secp256k1Keypair.import(Buffer.from(jwk.d, 'base64url'))
  const bindings = testBindings({
    PDS_ENTRYWAY_URL: issuer,
    PDS_ENTRYWAY_DID: iss,
    PDS_ENTRYWAY_JWT_VERIFY_KEY_K256_PUBLIC_KEY_HEX: keypair.publicKeyStr('hex'),
    PDS_ENTRYWAY_PLC_ROTATION_KEY: keypair.did(),
    PDS_ENTRYWAY_REQUIRE_SERVICE_AUTH: 'true',
  })
  const plc = plcFixture()
  const requests = []
  const mf = worker(bindings, {
    outboundService: async (req) => {
      if (new URL(req.url).origin !== issuer) return plc.outboundService(req)
      requests.push(req)
      return Response.json({
        ...user,
        accessJwt: 'new-access',
        refreshJwt: 'new-refresh',
        active: false,
      })
    },
  })
  t.after(() => mf.dispose())
  const protectedResource = await ok(
    mf.dispatchFetch(origin + '/.well-known/oauth-protected-resource'),
  )
  assert.deepEqual(protectedResource.authorization_servers, [issuer])
  const change = await mf.dispatchFetch(origin + '/.well-known/change-password', {
    redirect: 'manual',
  })
  assert.equal(change.headers.get('location'), issuer + '/.well-known/change-password')
  assert.equal(
    (await mf.dispatchFetch(origin + '/.well-known/oauth-authorization-server')).status,
    404,
  )

  const lxm = 'com.atproto.server.createAccount'
  const unauthenticated = await rpc(mf, lxm, { body: user })
  assert.equal(unauthenticated.status, 401)
  const sign = (lxm) => createServiceJwt({ keypair, iss, aud: service, lxm })
  const token = await sign(lxm)
  const reserve = async (method, field) => {
    const nsid = 'com.atproto.server.' + method
    const rejected = await rpc(mf, nsid, { token, body: {} })
    assert.equal(rejected.status, 401)
    await rejected.text()
    const output = await ok(rpc(mf, nsid, { token: await sign(nsid), body: {} }))
    assert.match(output[field], /^did:key:/)
    return output[field]
  }
  const handle = 'genesis.test'
  const { did, op } = await createOp({
    signingKey: await reserve('reserveSigningKey', 'signingKey'),
    kemKey: await reserve('reserveKemKey', 'kemKey'),
    rotationKeys: [keypair.did()],
    handle,
    pds: origin,
    signer: keypair,
  })
  const genesis = await ok(
    rpc(mf, lxm, { token: await sign(lxm), body: { handle, did, plcOp: op } }),
  )
  assert.equal(genesis.did, did)
  assert.deepEqual(plc.docs.get(did), op)
  const account = await ok(rpc(mf, lxm, { token, body: user }))
  assert.equal(account.did, user.did)
  const client_ip = '203.0.113.5'
  const relay = await new SignJWT({ client_ip })
    .setProtectedHeader({ alg: 'ES256K', typ: 'JWT' })
    .setIssuer(iss)
    .setAudience(service)
    .setIssuedAt()
    .setExpirationTime('1m')
    .sign(privateKey)
  const refresh = (key) =>
    new SignJWT({ scope: 'com.atproto.refresh' })
      .setProtectedHeader({ alg: 'ES256K', typ: 'refresh+jwt' })
      .setSubject(user.did)
      .setAudience(iss)
      .setIssuedAt()
      .setExpirationTime('5m')
      .setJti(randomUUID())
      .sign(key)
  const send = (token) =>
    rpc(mf, 'com.atproto.server.refreshSession', {
      method: 'POST',
      token,
      headers: { 'x-entryway-relay': relay, 'x-forwarded-for': '192.0.2.8' },
    })
  const foreign = await generateKeyPair('ES256K')
  const refused = await send(await refresh(foreign.privateKey))
  assert.equal((await refused.json()).error, 'InvalidToken')
  assert.equal(requests.length, 0)
  const signed = await refresh(privateKey)
  assert.equal((await ok(send(signed))).refreshJwt, 'new-refresh')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].headers.get('x-forwarded-for'), client_ip)
  assert.equal(requests[0].headers.get('authorization'), 'Bearer ' + signed)
})

test('moderation requires the configured PLC issuer, audience and signature', async (t) => {
  const keypair = await Secp256k1Keypair.create()
  const plc = plcFixture()
  const issuer = async (handle) => {
    const { did, op } = await createOp({
      signingKey: keypair.did(),
      rotationKeys: [keypair.did()],
      handle,
      pds: 'https://mod.test',
      signer: keypair,
    })
    await plc.outboundService(
      new Request('https://plc.test/' + did, {
        method: 'POST',
        body: JSON.stringify(op),
      }),
    )
    return did
  }
  const iss = await issuer('moderator.test')
  const b = testBindings({
    PDS_MOD_SERVICE_URL: 'https://mod.test',
    PDS_MOD_SERVICE_DID: iss,
    PDS_LOCAL_DIAGNOSTICS: 'false',
  })
  const mf = worker(b, { outboundService: plc.outboundService })
  t.after(() => mf.dispose())
  const { did } = await signup(mf, b)
  const update = 'com.atproto.admin.updateSubjectStatus'
  const get = 'com.atproto.admin.getSubjectStatus'
  const sign = (lxm, options) => createServiceJwt({ keypair, iss, aud: service, lxm, ...options })
  const subject = { $type: 'com.atproto.admin.defs#repoRef', did }
  const body = { subject, takedown: { applied: true, ref: 'testing' } }
  for (const options of [
    { iss: await issuer('other.test') },
    { aud: did },
    { keypair: await Secp256k1Keypair.create() },
  ]) {
    const rejected = await rpc(mf, update, { token: await sign(update, options), body })
    assert.equal(rejected.status, 401)
    await rejected.text()
  }
  await ok(rpc(mf, update, { token: await sign(update), body }))
  const read = await ok(rpc(mf, get, { token: await sign(get), params: { did } }))
  assert.deepEqual(read.subject, subject)
  assert.deepEqual(read.takedown, body.takedown)
})

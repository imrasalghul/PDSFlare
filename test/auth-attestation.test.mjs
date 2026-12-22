import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { P256Keypair } from '@atproto/crypto'
import { JoseKey } from '@atproto/oauth-provider/provider'
import { PDS } from '@atproto/pds'
import { PDS as LegacyPDS } from '@atproto/pds-legacy'
import { buildClientAttestation, parseSpaceToken, spaceHostAud } from '@atproto/space'
import { ok, plcFixture, rpc, signup } from './client.mjs'
import { native } from './native.mjs'
import { testBindings, worker } from './worker.mjs'

// Each document contains valid JSON. Separate clients keep the provider's
// metadata and JWKS caches from hiding changes in the response Content-Type.
const json = 'application/json'
const cases = [
  ['valid', json, json],
  ['charset', json + '; charset=utf-8', json + '; charset=utf-8'],
  ['plain-metadata', 'text/plain', json, 'metadata'],
  ['missing-metadata', undefined, json, 'metadata'],
  ['plain-keys', json, 'text/plain', 'JWKS'],
  ['missing-keys', json, undefined, 'JWKS'],
  ['jwk-set', json, 'application/jwk-set+json', 'JWKS'],
]

function clientDocuments(key) {
  const documents = new Map()
  function add(url, data, type) {
    documents.set(
      url,
      () =>
        new Response(Buffer.from(JSON.stringify(data)), {
          headers: type ? { 'content-type': type } : {},
        }),
    )
  }
  const clients = cases.map(([name, metadataType, keysType, invalid]) => {
    const origin = 'https://' + name + '.test'
    const clientId = origin + '/client-metadata.json'
    const jwks = origin + '/jwks.json'
    add(
      clientId,
      {
        client_id: clientId,
        redirect_uris: [origin + '/cb'],
        response_types: ['code'],
        grant_types: ['authorization_code'],
        scope: 'atproto',
        application_type: 'web',
        token_endpoint_auth_method: 'private_key_jwt',
        dpop_bound_access_tokens: true,
        jwks_uri: jwks,
      },
      metadataType,
    )
    add(jwks, { keys: [key.publicJwk] }, keysType)
    return { clientId, jwks, invalid }
  })
  const requested = []
  const fetch = async (input, init) => {
    const req = input.url ? input : new Request(input, init)
    requested.push(req.url)
    assert.equal(req.headers.get('accept'), json)
    assert.ok(documents.has(req.url), req.url)
    return documents.get(req.url)()
  }
  return { clients, fetch, requested }
}

async function start(t, bindings, fetch, Server) {
  const plc = plcFixture()
  if (!Server) {
    const mf = worker(bindings, {
      outboundService: (req) =>
        new URL(req.url).origin === 'https://plc.test' ? plc.outboundService(req) : fetch(req),
    })
    t.after(() => mf.dispose())
    return mf
  }
  const dir = await mkdtemp(join(tmpdir(), 'pds-attestation-'))
  let host
  t.after(async () => {
    await host?.dispose()
    await rm(dir, { recursive: true, force: true })
  })
  host = await native(dir, bindings, plc, {}, Server)
  // Use the verifier from each native release with the same local client documents.
  const { ctx } = host.pds
  const Verifier = ctx.clientAttestationVerifier.constructor
  ctx.clientAttestationVerifier = new Verifier(fetch, ctx.oauthProvider.replayManager)
  return host
}

for (const [name, Server] of [
  ['legacy native', LegacyPDS],
  ['native', PDS],
  ['Worker', null],
]) {
  test(name + ' validates content types for Space client attestations', async (t) => {
    const key = await JoseKey.generate(['ES256'], 'client-key')
    const { clients, fetch, requested } = clientDocuments(key)
    const bindings = testBindings({ PDS_LOCAL_DIAGNOSTICS: 'false' })
    const host = await start(t, bindings, fetch, Server)
    const { did, accessJwt } = await signup(host, bindings)
    const policy = {
      $type: 'com.atproto.memberspace.policy',
      publicRead: true,
      allowedApps: clients.map(({ clientId }) => clientId),
    }
    const { space } = await ok(
      rpc(host, 'com.atproto.space.createSpace', {
        token: accessJwt,
        body: { spaceType: 'com.example.group', policy },
      }),
    )
    const credentialKey = (await P256Keypair.create()).did()
    for (const { clientId, jwks, invalid } of clients) {
      const { header, payload } = buildClientAttestation({ clientId, aud: spaceHostAud(did) })
      const clientAttestation = await key.createJwt({ alg: 'ES256', ...header }, payload)
      const response = await rpc(host, 'com.atproto.space.authorizeSpaceSync', {
        body: { space, credentialKey, clientAttestation },
      })
      // Before 0.7.3 the verifier parsed JSON without checking the media type.
      const rejected = Server !== LegacyPDS && invalid
      assert.deepEqual(requested.splice(0), rejected === 'metadata' ? [clientId] : [clientId, jwks])
      if (rejected) {
        assert.equal(response.status, 400, clientId)
        assert.deepEqual(await response.json(), {
          error: 'InvalidClientAttestation',
          message:
            rejected === 'metadata'
              ? `Could not resolve client metadata for "${clientId}"`
              : `Could not resolve client JWKS from "${jwks}"`,
        })
      } else {
        const { credential } = await ok(response)
        assert.equal(parseSpaceToken('credential', credential).payload.sub, space, clientId)
      }
    }
  })
}

import { parseDidKey } from '@atproto/crypto'
import { test } from 'node:test'
import { isDeepStrictEqual } from 'node:util'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createECDH } from 'node:crypto'
import { native } from './native.mjs'
import { plcFixture, rpc } from './client.mjs'
import { worker, testBindings } from './worker.mjs'

async function response(r) {
  const contentType = r.headers.get('content-type')
  const body = contentType?.startsWith('application/json') ? await r.json() : await r.text()
  return { status: r.status, contentType, cors: r.headers.get('access-control-allow-origin'), body }
}

test('native and Worker XRPC routing, input validation and authorization across all configurations', async () => {
  const profiles = {}
  const inventory = {}
  const failures = []
  const ec = createECDH('secp256k1')
  ec.generateKeys()
  const key = ec.getPublicKey('hex', 'compressed')
  for (const profile of ['base', 'appView', 'entryway', 'entryway+appView']) {
    const entry = profile.includes('entryway'),
      view = profile.includes('appView')
    const b = testBindings({
      ...(entry
        ? {
            PDS_ENTRYWAY_URL: 'https://entry.test',
            PDS_ENTRYWAY_DID: 'did:web:entry.test',
            PDS_ENTRYWAY_JWT_VERIFY_KEY_K256_PUBLIC_KEY_HEX: key,
            PDS_ENTRYWAY_PLC_ROTATION_KEY: 'did:key:zExample',
          }
        : {}),
      ...(view
        ? {
            PDS_BSKY_APP_VIEW_URL: 'https://appview.test',
            PDS_BSKY_APP_VIEW_DID: 'did:web:appview.test',
          }
        : {}),
    })
    const dir = await mkdtemp(join(tmpdir(), 'pdsflare-profile-'))
    const plc = plcFixture()
    const mf = worker(b, { outboundService: plc.outboundService })
    let server
    try {
      server = await native(dir, b, plc, {
        ...(entry
          ? {
              entrywayUrl: b.PDS_ENTRYWAY_URL,
              entrywayDid: b.PDS_ENTRYWAY_DID,
              entrywayJwtVerifyKeyK256PublicKeyHex: key,
              entrywayPlcRotationKey: b.PDS_ENTRYWAY_PLC_ROTATION_KEY,
            }
          : {}),
        ...(view
          ? { bskyAppViewUrl: b.PDS_BSKY_APP_VIEW_URL, bskyAppViewDid: b.PDS_BSKY_APP_VIEW_DID }
          : {}),
      })
      profiles[profile] = server.routes.length
      for (const route of server.routes) {
        const name = route.$lxm
        const type = route.main.type
        const item = (inventory[name] ??= { type, profiles: [] })
        item.profiles.push(profile)
        if (type === 'subscription') continue
        assert(['procedure', 'query'].includes(type))
        const probe = async (instance) =>
          response(await rpc(instance, name, type === 'procedure' ? { body: {} } : {}))
        const baseline = await probe(server)
        const actual = await probe(mf)
        // Both reservations intentionally mint fresh keypairs.
        const keyField =
          name === 'com.atproto.server.reserveSigningKey'
            ? 'signingKey'
            : name === 'com.atproto.server.reserveKemKey'
              ? 'kemKey'
              : undefined
        if (keyField) {
          assert.notEqual(actual.body[keyField], baseline.body[keyField])
          for (const result of [actual, baseline]) {
            const { jwtAlg, keyBytes } = parseDidKey(result.body[keyField])
            result.body[keyField] = { jwtAlg, length: keyBytes.length }
          }
        }
        if (!isDeepStrictEqual(baseline, actual) || actual.status >= 500)
          failures.push({ profile, name, baseline, actual })
      }
    } finally {
      await mf.dispose()
      await server?.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  }
  assert.deepEqual(profiles, { base: 99, appView: 110, entryway: 101, 'entryway+appView': 112 })
  assert.equal(Object.keys(inventory).length, 112)
  const ledger =
    JSON.stringify(Object.fromEntries(Object.entries(inventory).sort()), null, 2) + '\n'
  if (process.env.WRITE_INVENTORY === '1') await writeFile('docs/routes.json', ledger)
  assert.equal(await readFile('docs/routes.json', 'utf8'), ledger)
  assert.deepEqual(failures, [])
})

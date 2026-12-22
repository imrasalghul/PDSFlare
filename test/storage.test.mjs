import { randomBytes } from 'node:crypto'
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { build } from 'esbuild'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { adaptations } from '../scripts/adaptations.mjs'
import { schema } from '../scripts/schema.mjs'
import { storagePlugin } from '../scripts/storage-plugin.mjs'

let mf
before(async () => {
  await schema()
  const { outputFiles } = await build({
    entryPoints: ['test/storage-worker.ts'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'es2024',
    write: false,
    external: ['cloudflare:*', 'node:*'],
    conditions: ['workerd', 'worker'],
    banner: {
      js: "import {createRequire as __pdsRequire} from 'node:module'; const require=__pdsRequire('/storage.mjs');",
    },
    plugins: [storagePlugin(), adaptations],
  })
  mf = new Miniflare(
    convertV4MiniflareOptions({
      cf: false,
      modules: true,
      script: outputFiles[0].text,
      compatibilityDate: '2026-12-17',
      compatibilityFlags: ['nodejs_compat'],
      r2Buckets: ['BLOBS'],
      durableObjects: { DB: { className: 'PdsDatabase', useSQLite: true } },
      bindings: { PDS_KEY_ENCRYPTION_SECRET: randomBytes(32).toString('hex') },
    }),
  )
  await mf.ready
})
after(async () => {
  await mf?.dispose()
})

for (const name of ['blobs', 'races', 'multipart', 'secrets', 'reservations', 'repo', 'staging']) {
  test('Worker storage / ' + name, async () => {
    const response = await mf.dispatchFetch('https://storage.example/' + name)
    const body = await response.text()
    assert.equal(response.status, 200, body)
    assert.equal(body, 'ok')
  })
}

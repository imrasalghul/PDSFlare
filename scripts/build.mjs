import { writesPlugin } from './writes-plugin.mjs'
import { metricsPlugin } from './metrics-plugin.mjs'
import { jobsPlugin } from './jobs-plugin.mjs'
import { opsPlugin } from './ops.mjs'
import { storagePlugin } from './storage-plugin.mjs'
import { build } from 'esbuild'
import { adaptations } from './adaptations.mjs'
import { readFile, writeFile } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import { schema } from './schema.mjs'
import { authPlugin } from './auth-plugin.mjs'

await schema()
const { federationPlugin } = await import('./federation-plugin.mjs')
const result = await build({
  entryPoints: ['src/index.ts'],
  outfile: 'dist/worker.mjs',
  bundle: true,
  platform: 'node',
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  format: 'esm',
  target: 'es2024',
  treeShaking: true,
  legalComments: 'external',
  minify: !process.env.DEBUG_BUILD,
  keepNames: true,
  external: ['cloudflare:*', 'node:*'],
  conditions: ['node'],
  banner: {
    js: "import {createRequire as __pdsRequire} from 'node:module'; const require=__pdsRequire('/worker.mjs');",
  },
  metafile: true,
  plugins: [
    federationPlugin(),
    authPlugin(),
    storagePlugin(),
    opsPlugin(),
    jobsPlugin(),
    metricsPlugin(),
    writesPlugin(),
    adaptations,
  ],
})
await writeFile('dist/meta.json', JSON.stringify(result.metafile))
const bundle = await readFile('dist/worker.mjs')
console.log('Worker bundle', bundle.length, 'bytes,', gzipSync(bundle).length, 'bytes gzipped')

import { output } from './output.mjs'
await output()

// A source-integrity check and inclusion report, independent of behavioral tests.
import {
  readlinkSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  existsSync,
  mkdirSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { parse as yaml } from 'yaml'
import { join } from 'node:path'

const pins = {
  pds: '8b29654df2c6b72e6bac7f8e4afada535528d888',
  atproto: '348394af9110f42261299c8d15267286eaa716ee',
}
const meta = JSON.parse(readFileSync('dist/meta.json'))
const inventory = JSON.parse(readFileSync('docs/routes.json'))
const pkg = 'node_modules/@atproto/pds/dist/'
const js = meta.outputs['dist/worker.mjs'].inputs
const files = {}
const sha = (value) => createHash('sha256').update(value).digest('hex')
function index(file, label, content = readFileSync(file)) {
  const bytes = Buffer.from(content)
  const lines = bytes.includes(0) ? [] : bytes.toString('utf8').split('\n')
  if (lines.at(-1) === '') lines.pop()
  const lineCheck = createHash('sha256')
  for (const [line, text] of lines.entries())
    lineCheck.update(String(line + 1) + '\0' + text + '\n')
  files[file] = {
    label,
    sha256: sha(bytes),
    lines: lines.length,
    lineDigest: lineCheck.digest('hex'),
  }
}
function walk(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .filter((f) => f.name !== 'node_modules')
    .flatMap((f) => {
      const path = join(dir, f.name)
      return f.isDirectory() ? walk(path) : f.isFile() ? [path] : []
    })
    .sort()
}
function git(root, ...args) {
  return execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  }).trim()
}

if (process.argv.includes('--upstream')) {
  mkdirSync('.reference', { recursive: true })
  for (const [name, rev] of Object.entries(pins)) {
    const root = '.reference/' + name
    if (!existsSync(root)) {
      mkdirSync(root)
      git(root, 'init', '--quiet')
      git(root, 'remote', 'add', 'origin', 'https://github.com/bluesky-social/' + name + '.git')
      git(root, 'fetch', '--depth=1', '--filter=blob:none', 'origin', rev)
      if (name === 'atproto')
        git(
          root,
          'sparse-checkout',
          'set',
          'packages/pds',
          'packages/dev-env',
          'packages/xrpc-server',
          'packages/oauth/oauth-provider',
          'packages/repo',
        )
      git(root, 'checkout', '--detach', '--quiet', rev)
    }
    assert.equal(git(root, 'rev-parse', 'HEAD'), rev, 'Unexpected reference revision for ' + root)
    const paths =
      name === 'pds'
        ? []
        : [
            'packages/pds',
            'packages/xrpc-server',
            'packages/oauth/oauth-provider',
            'packages/repo',
            'packages/dev-env',
          ]
    const entries = git(root, 'ls-tree', '-r', rev, '--', ...paths).split('\n')
    for (const entry of entries) {
      const [, blob, rel] = entry.match(/^\d+ blob (\w+)\t(.+)$/)
      const file = join(root, rel)
      const bytes = entry.startsWith('120000 ')
        ? Buffer.from(readlinkSync(file))
        : readFileSync(file)
      const hash = createHash('sha1')
        .update('blob ' + bytes.length + '\0')
        .update(bytes)
        .digest('hex')
      assert.equal(hash, blob, 'Changed reference ' + file)
      index(file, 'git:' + name, bytes)
    }
  }
  const source = yaml(readFileSync('.reference/pds/service/pnpm-lock.yaml', 'utf8')).packages
  const installed = JSON.parse(readFileSync('package-lock.json')).packages
  // The distribution still pins the earlier server. Check every changed
  // dependency against a separately captured npm registry integrity pin.
  const update = JSON.parse(readFileSync('scripts/server-integrities.json'))
  const used = new Set()
  const bundled = new Set(
    Object.keys(meta.inputs)
      .filter((f) => f.startsWith('node_modules/'))
      .map((f) => f.match(/.*node_modules\/(?:@[^/]+\/)?[^/]+/)[0]),
  )
  for (const key of bundled) {
    const name = key.split('node_modules/').at(-1)
    const { version, integrity } = installed[key]
    const id = name + '@' + version
    const pinned = source[id]?.resolution.integrity ?? update[id]
    assert(pinned, 'Unpinned bundled dependency ' + id)
    assert.equal(integrity, pinned, 'Unexpected package integrity ' + key)
    if (update[id]) used.add(id)
  }
  assert.deepEqual(used, new Set(Object.keys(update)), 'Stale package pins')
  assert.equal(
    JSON.parse(readFileSync('.reference/atproto/packages/pds/package.json')).version,
    JSON.parse(readFileSync('package.json')).dependencies['@atproto/pds'],
  )
  assert.equal(
    JSON.parse(readFileSync('.reference/pds/service/package.json')).dependencies['@atproto/pds'],
    installed['node_modules/@atproto/pds-legacy'].version,
  )
  await import('./checklist.mjs')
}
const offBundle = [
  [
    /\/db\/schema(?:\/|\.js)|^db\/tables\/|^(?:util|read-after-write)\/types\.js$|^actor-store\/actor-store-resources.js$/,
    'types',
  ],
  [/^actor-store\/(?:db\/|migrate.js)/, 'schema build and offline migration'],
  [/^scripts\//, 'isolated operator commands'],
  [/^db\/sqlite-dialect.js$/, 'Durable Object driver'],
  [/^(redis|replay-store).js$/, 'Durable Object cache'],
  [/^telemetry.js$/, 'Worker observability'],
  [/^(app-view|util\/debug).js$/, 'not imported by upstream server'],
]
let generated = 0,
  matched = 0
for (const file of walk(pkg).filter((f) => f.endsWith('.js'))) {
  const rel = file.slice(pkg.length)
  const map = JSON.parse(readFileSync(file + '.map'))
  const source = map.sourcesContent[0]
  const gitFile = '.reference/atproto/packages/pds/src/' + rel.slice(0, -3) + '.ts'
  if (/^(lexicons\/|mailer\/templates\/)/.test(rel)) generated++
  else if (process.argv.includes('--upstream')) {
    assert.equal(sha(source), files[gitFile]?.sha256, 'Source map mismatch ' + rel)
    matched++
  }
  let reason = file in js ? 'linked' : offBundle.find(([pattern]) => pattern.test(rel))?.[1]
  assert(reason, 'Unaccounted upstream file ' + rel)
  if (rel.startsWith('api/')) assert.equal(reason, 'linked', rel)
  index(file, reason)
  index('source/' + rel.slice(0, -3) + '.ts', 'embedded source', source)
}
for (const [name, def] of Object.entries(inventory)) {
  assert(['procedure', 'query', 'subscription'].includes(def.type))
  assert(def.profiles.length)
}
assert.equal(Object.keys(inventory).length, 112)
for (const file of Object.keys(meta.inputs).filter(
  (f) => f.startsWith('node_modules/') && !(f in files) && existsSync(f),
))
  index(file, 'dependency')
for (const file of [
  ...walk('src'),
  ...walk('test'),
  ...walk('scripts'),
  ...walk('docs'),
  ...walk('licenses'),
  ...walk('.github/workflows'),
  '.prettierrc.json',
  '.prettierignore',
  '.gitignore',
  'deployment.example.json',
  'README.md',
  'LICENSE',
  'NOTICE.md',
  'package.json',
  'package-lock.json',
  'cloudflare.config.ts',
  'tsconfig.json',
])
  index(file, 'port')
const totals = {}
for (const { label, lines } of Object.values(files)) {
  const row = (totals[label] ??= { files: 0, lines: 0 })
  row.files++
  row.lines += lines
}
writeFileSync(
  'dist/source-audit.json',
  JSON.stringify({ pins, totals, matched, generated, files }, null, 2) + '\n',
)
console.table(totals)
console.log('Upstream source map matches:', matched, 'Generated modules:', generated)

// The suite map is part of the checked-in compatibility ledger. Keep the
// distinction between running an upstream file and testing related behavior.
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import config, { proxySuites } from '../test/upstream/config.mjs'

const base = '.reference/atproto/packages/'
const direct = new Set([...config.test.include, ...proxySuites])
const files = {}
const groups = [
  ['pds/tests', 'PDS integration', 78],
  ['pds/src', 'PDS units', 34],
  ['oauth/oauth-provider/src', 'OAuth provider', 19],
  ['xrpc-server/tests', 'XRPC server', 13],
]
const sources = {
  accounts: 'accounts auth-accounts',
  mail: 'accounts federation-services',
  access: 'auth-accounts auth-oauth',
  oauth: 'auth-oauth',
  server: 'differential routes',
  limits: 'auth-accounts accounts',
  proxy: 'federation routes chat',
  identity: 'accounts federation',
  upload: 'storage-http storage storage-migration',
  store: 'storage migration',
  sql: 'migration phase writes',
  transfer: 'transfer migration',
  write: 'writes routes',
  jobs: 'jobs migration',
  spaces: 'routes storage-import jobs',
  attestation: 'auth-attestation',
  cursor: 'sync frames outbox',
  metrics: 'metrics',
  recovery: 'ops',
  config: 'configure phase',
  races: 'accounts writes outbox',
}
function map(root, group, names) {
  for (const n of names.split(' ')) {
    const path = root + '/' + n + '.test.ts'
    assert.ok(existsSync(base + path) && !files[path], path)
    files[path] = group
  }
}
const integration = (code, names) => map('pds/tests', code, names)
integration(
  'accounts',
  'account-deactivation account-deletion account-manager account-status kem-key-accounts takedown-appeal',
)
integration(
  'limits',
  'account-manager.rate-limits.reset-password account-manager.rate-limits.sign-in rate-limits redis-fail-open',
)
integration('transfer', 'account-migration')
integration(
  'access',
  'entryway-api-url entryway-migration entryway-relay-logging entryway-relay entryway-service-auth entryway-spaces-migration entryway',
)
integration('upload', 'file-uploads')
integration('sql', 'forward-compatible-migrations sqlite-synchronous')
integration('identity', 'handles plc-operations plc-rotation-key-override ssrf')
integration('oauth', 'oauth-deactivation oauth')
integration(
  'proxy',
  'proxied/admin proxied/appview-limit proxied/decompression-bound proxied/feedgen proxied/notif proxied/procedures proxied/proxy-catchall proxied/proxy-header proxied/proxy-oauth-aud proxied/read-after-write proxied/views',
)
integration('metrics', 'proxied/appview-limit-metrics')
integration('races', 'races')
integration('recovery', 'recovery')
integration('cursor', 'sequencer sync/firehose')
integration(
  'jobs',
  'space/notifications spaces-migration-health spaces-migration-pre-spaces-boot spaces-migration-publisher spaces-migration-recount spaces-migration-sweep',
)
const unit = (code, names) => map('pds/src', code, names)
unit(
  'accounts',
  'account-deleter account-manager/helpers/account account-manager/helpers/email-auth-factor',
)
unit(
  'spaces',
  'account-manager/helpers/revoked-space-credential actor-store/space/queries actor-store/space/transactor actor-store/space/uri-range util/did-rkey',
)
unit('attestation', 'client-attestation-verifier')
unit('store', 'actor-store/actor-store actor-store/db/migrations/schema')
unit('upload', 'actor-store/blob/transactor disk-blobstore')
unit('write', 'actor-store/repo/transactor repo/prepare')
unit('metrics', 'api/com/atproto/space/sync-metrics events')
unit('cursor', 'api/com/atproto/sync/subscribeRepos sequencer/db/index')
unit('config', 'config/config')
unit('sql', 'db/db db/migrator')
unit('server', 'error')
unit('identity', 'handle/index util/ip')
unit('mail', 'mailer/index')
unit('proxy', 'pipethrough proxy-limiter')
unit('limits', 'rate-limits replay-store util/timing-safe')
unit('jobs', 'spaces-migration/pacing spaces-migration/progress spaces-migration/scope')
map(
  'oauth/oauth-provider/src',
  'oauth',
  'account/account-manager account/login-hint customization/build-customization-coep customization/build-customization-csp customization/build-customization-css hcaptcha/hcaptcha-manager lexicon/lexicon-manager lib/csp/index lib/http/stream lib/redis oauth-provider oauth-provider-safe-fetch rate-limit/rate-limit-manager request/request-manager router/account-api-rate-limits router/consent-approved-scopes router/consent-terms router/create-authorization-page-middleware token/token-manager',
)
map(
  'xrpc-server/tests',
  'server',
  'auth bodies errors ipld parameters parsing procedures queries responses',
)
map('xrpc-server/tests', 'cursor', 'frames subscriptions')
map('xrpc-server/tests', 'limits', 'rate-limiter')
map('xrpc-server/tests', 'upload', 'stream')

const content = [
  '# Upstream test inventory',
  '',
  'The pinned release has 144 suites in these four groups. Three underscore-prefixed fixture modules contain setup code. They are excluded from the suite count.',
  '',
  '**Direct** means the unmodified test file runs against the Worker with the [network and storage fixtures](../test/upstream/README.md). **Related** links to local tests for the feature or its platform replacement. The original file is skipped in this case. **Native and related** runs the original test in the [native reference suite](../test/native-units.mjs) and uses the linked tests to check the corresponding Worker behavior. A related link does not certify every assertion in the upstream file. In particular, the platform replaces local filesystem flags, Redis failure behavior and in-process instrumentation.',
  '',
  'The upstream server suite skips its unavailable-database test. The [Worker outage test](../test/phase.test.mjs) injects a storage failure and checks the 503 response separately.',
  '',
  'Run `npm run verify` for the source checks, native units and core Worker suites. Run `npm ci --prefix test/network --ignore-scripts --no-audit` and `npm run test:network` for the loopback network suites. The names below are relative to the indicated directory in the [pinned source](https://github.com/bluesky-social/atproto/tree/348394af9110f42261299c8d15267286eaa716ee/packages).',
]
let count = 0
for (const [root, title, size] of groups) {
  const paths = readdirSync(base + root, { recursive: true })
    .filter((p) => p.endsWith('.test.ts') && !/(^|\/)_[^/]*\.test\.ts$/.test(p))
    .sort()
  assert.equal(paths.length, size, root)
  content.push(
    '',
    '## ' + title + ' (' + size + ')',
    '',
    '`packages/' + root + '/`',
    '',
    '| Suite | Execution | Evidence |',
    '| --- | --- | --- |',
  )
  for (const path of paths) {
    const rel = root + '/' + path
    const run = direct.has(base + rel)
    const cat = files[rel]
    if (run) count++
    else assert(cat, 'No test mapping for ' + rel)
    const native =
      root === 'pds/src' || rel === 'oauth/oauth-provider/src/oauth-provider-safe-fetch.test.ts'
    const links = run
      ? proxySuites.includes(base + rel)
        ? '[Local network](../test/network/config.mjs)'
        : '[Vitest](../test/upstream/config.mjs)'
      : sources[cat]
          .split(' ')
          .map((name) => {
            const test = 'test/' + name + '.test.mjs'
            assert(existsSync(test), test)
            return '[' + name + '](../' + test + ')'
          })
          .join(', ')
    content.push(
      '| `' +
        path +
        '` | ' +
        (run ? 'Direct' : native ? 'Native and related' : 'Related') +
        ' | ' +
        links +
        ' |',
    )
  }
}
assert.equal(count, direct.size)
const filename = 'docs/upstream-tests.md'
const output = content.join('\n') + '\n'
if (process.argv.includes('--write')) writeFileSync(filename, output)
assert(
  readFileSync(filename, 'utf8') === output,
  'Review the test matrix and run node scripts/checklist.mjs --write',
)
console.log('Mapped all 144 upstream suites, including', count, 'direct Worker suites')

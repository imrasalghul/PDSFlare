// Execute the pinned upstream suites unmodified. Only their network fixture
// and reference to generated files are redirected.
import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'
const suites = [
  'moderator-auth',
  'auth',
  'account',
  'email-auth-factor',
  'email-confirmation',
  'oauth-lexicon',
  'space/access',
  'space/migration',
  'space/auth',
  'space/registration',
  'space/records',
  'space/policy',
  'space/sync',
  'server',
  'invite-codes',
  'sync/sync',
  'sync/subscribe-repos',
  'sync/invertible-ops',
  'session-and-preferences-contract',
  'get-service-auth',
  'crud',
  'app-passwords',
  'preferences',
  'invites-admin',
  'moderation',
  'blob-deletes',
  'sync/list',
  'import-repo',
  'create-post',
]
// These use a separate Vitest project with the real dev-env AppView services
// and an ephemeral loopback PostgreSQL cluster. See test/network/config.mjs.
export const proxySuites = [
  'admin',
  'appview-limit',
  'appview-limit-metrics',
  'decompression-bound',
  'feedgen',
  'notif',
  'procedures',
  'proxy-catchall',
  'proxy-header',
  'proxy-oauth-aud',
  'read-after-write',
  'views',
].map((name) => '.reference/atproto/packages/pds/tests/proxied/' + name + '.test.ts')
export default defineConfig({
  plugins: [
    {
      name: 'local-attestation-client',
      transform(code, id) {
        if (id.endsWith('/packages/dev-env/src/service-profile-lexicon.ts')) {
          // Reuse the native seed documents without running a separate PLC.
          if (!code.includes('const LEXICONS:')) throw new Error('Unexpected lexicon fixture')
          return code.replace('const LEXICONS:', 'export const LEXICONS:')
        }
        if (!id.endsWith('/packages/pds/tests/_space.ts')) return
        // The native fixture injects a loopback-only fetch function into a
        // running PDS. Resolve a test hostname in our isolated network instead.
        const original = 'base = `http://127.0.0.1:'
        if (!code.includes(original)) throw new Error('Unexpected mock client fixture')
        // Node's vi.spyOn cannot cross into a workerd isolate. The fixture
        // issues scoped tokens and signs requests before dispatch instead.
        const spy =
          /    const verifier = actor\.pds\.ctx\.authVerifier\.oauthVerifier[\s\S]*?\n  \}/
        if (!spy.test(code)) throw new Error('Unexpected asOAuth fixture')
        return code
          .replace(original, 'base = `https://client.fixture.test:')
          .replace(spy, '    return actor.pds.asOAuth(actor, scope)\n  }')
      },
      enforce: 'pre',
    },
  ],
  oxc: { tsconfig: resolve('tsconfig.json') },
  resolve: {
    alias: [
      {
        find: /^(?:\.\.\/|\.\/)+_fixtures\.js$/,
        replacement: resolve('test/upstream/fixtures.ts'),
      },
      {
        find: /^(?:\.\.\/)+src\/lexicons\/index\.js$/,
        replacement: resolve('node_modules/@atproto/pds/dist/lexicons/index.js'),
      },
      {
        find: /^(?:\.\.\/)+src\/(account-manager|api|lexicons|client-attestation-verifier|repo|util)(.*)$/,
        replacement: resolve('node_modules/@atproto/pds/dist') + '/$1$2',
      },
      { find: '@atproto/dev-env', replacement: resolve('test/upstream/dev-env.ts') },
      { find: 'pds-upstream', replacement: resolve('node_modules/@atproto/pds/dist') },
    ],
  },
  test: {
    include: suites.map((name) => '.reference/atproto/packages/pds/tests/' + name + '.test.ts'),
    hookTimeout: 45000,
    testTimeout: 45000,
    fileParallelism: false,
    update: 'none',
    pool: 'forks',
  },
})

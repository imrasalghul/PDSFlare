// Run the upstream PDS and OAuth provider unit suites as a reference alongside
// the Worker tests. Resolve generated lexicons from the same npm release.
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

const provider = createRequire(import.meta.resolve('@atproto/oauth-provider/provider'))

export default defineConfig({
  plugins: [
    {
      name: 'oauth-provider-dependencies',
      enforce: 'pre',
      resolveId(id, importer) {
        // The provider can use newer resolvers than the PDS's other dependencies.
        if (
          importer?.includes('/packages/oauth/oauth-provider/') &&
          id.startsWith('@atproto-labs/')
        )
          return provider.resolve(id)
      },
    },
  ],
  oxc: { tsconfig: resolve('tsconfig.json') },
  resolve: {
    alias: [
      {
        find: /^(?:\.\.\/|\.\/)+lexicons\/(.+)$/,
        replacement: resolve('node_modules/@atproto/pds/dist/lexicons') + '/$1',
      },
    ],
  },
  test: {
    include: [
      '.reference/atproto/packages/pds/src/**/*.test.ts',
      '.reference/atproto/packages/oauth/oauth-provider/src/oauth-provider-safe-fetch.test.ts',
    ],
    // These two modules only provide fixtures for other suites.
    exclude: ['**/_fixtures.test.ts', '**/_test-db.test.ts'],
    hookTimeout: 30000,
    testTimeout: 30000,
    fileParallelism: false,
    update: 'none',
    pool: 'forks',
  },
})

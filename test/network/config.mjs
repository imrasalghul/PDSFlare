import { resolve } from 'node:path'
import base, { proxySuites } from '../upstream/config.mjs'

export default {
  ...base,
  resolve: {
    alias: [
      { find: /^(?:\.\.\/|\.\/)+_fixtures\.js$/, replacement: resolve('test/network/fixtures.ts') },
      { find: '@atproto/dev-env', replacement: resolve('test/network/dev-env.mjs') },
      {
        find: /^(?:\.\.\/)+src\/pipethrough\.js$/,
        replacement: resolve('test/network/oauth-handler.ts'),
      },
      {
        find: /^(?:\.\.\/)+dist\/events\.js$/,
        replacement: resolve('node_modules/@atproto/pds/dist/events.js'),
      },
      ...base.resolve.alias,
    ],
  },
  test: {
    ...base.test,
    include: proxySuites,
    setupFiles: ['test/network/loopback.mjs'],
    globalSetup: ['test/network/postgres.mjs'],
    hookTimeout: 90_000,
  },
}

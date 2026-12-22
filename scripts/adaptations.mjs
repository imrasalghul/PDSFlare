import { resolve, join, relative } from 'node:path'
import { readFile } from 'node:fs/promises'
import { dist } from './schema.mjs'
const src = (path) => JSON.stringify(resolve('src', path + '.ts'))
const adapt = (code, pattern, replacement) => {
  if (!code.match(pattern))
    throw new Error('Upstream implementation changed. Review adapter ' + pattern)
  return code.replace(pattern, () => replacement)
}
const modules = {
  'db/db.js'(code) {
    code = adapt(
      code,
      /import SqliteDB from 'better-sqlite3';/,
      `import {openSql,withinTransaction} from ${src('driver')};`,
    )
    code = adapt(
      code,
      /    static sqlite\(location, opts\) \{[\s\S]*?(?=    async transactionNoRetry)/,
      `
    static sqlite(location) {
      const db = new Database(openSql(location));
      db.location = location;
      return db;
    }
    async ensureWal() {}
    async ensureSynchronousFull() {}
    async transactionNoRetry(fn) {
      return withinTransaction(this.location, () => this.executeTransaction(fn));
    }
`,
    )
    return adapt(
      code,
      /async transactionNoRetry\(fn\) \{\s*this.assertNotTransaction\(\);/,
      'async executeTransaction(fn) { this.assertNotTransaction();',
    )
  },
  'context.js'(code) {
    code = adapt(
      code,
      /import \{ KmsKeypair, S3BlobStore \} from '@atproto\/aws';/,
      `import { KmsKeypair } from 'pdsflare:kms-keypair'; import { R2BlobStore as S3BlobStore } from ${src('storage/blobs')};`,
    )
    code = adapt(code, /import \{ getRedisClient \} from '.\/redis.js';/, '')
    code = adapt(
      code,
      /const redisScratch = cfg.redis[\s\S]*?(?=        \/\/ One limiter)/,
      `const redisScratch = undefined;
        const replayStore = new ReplayStore();
`,
    )
    for (const key of ['didCache', 'accountManager']) {
      code = adapt(
        code,
        new RegExp('await ' + key + '\\.migrateOrThrow\\(\\);'),
        '// The Durable Object applies its schema on first access.',
      )
    }
    return (
      `import { ReplayStore } from ${src('auth/replay')};
` + code
    )
  },
  'rate-limits.js'(code) {
    return (
      `import {Limits} from ${src('auth/replay')};\n` +
      adapt(code, /new MemoryRateLimiter\(/g, 'new Limits(')
    )
  },
  'sequencer/sequencer.js'(code) {
    // Deletion is atomic with its #account event in PdsDatabase.append.
    code = adapt(
      code,
      /await this.db.executeWithRetry\(this.db.db\s*\.deleteFrom\('repo_seq'\)[^;]+;/,
      '',
    )
    return (
      `import {sequence,afterCommit} from ${src('driver')};\n` +
      adapt(
        code,
        /const rows = await this.db.executeWithRetry\(this.db.db.insertInto\('repo_seq'\)[\s\S]*?return rows.map\(\(row\) => row.seq\);/,
        `const seqs=await sequence(events);
      await afterCommit(async () => this.crawlers.notifyOfUpdate());
      return seqs;`,
      )
    )
  },
  'disk-blobstore.js': () => `export { R2BlobStore as DiskBlobStore } from ${src('storage/blobs')}`,
  'actor-store/actor-store.js': () => `export { ActorStore } from ${src('storage/actor-store')}`,
  'background.js': () => `export { BackgroundQueue } from ${src('background')}`,
  'logger.js'(code) {
    const names = [...code.matchAll(/export const (\w+Logger) = /g)]
      .map((x) => x[1])
      .filter((x) => x !== 'httpLogger')
    return (
      `import {createLogger} from ${src('logger')}; export {httpLogger,loggerMiddleware} from ${src('logger')};\n` +
      names.map((name) => `export const ${name}=createLogger('${name}');`).join('\n')
    )
  },
}
export const adaptations = {
  name: 'worker-runtime',
  setup(b) {
    b.onResolve({ filter: /^pds-upstream\// }, ({ path }) => ({ path: join(dist, path.slice(13)) }))
    b.onLoad({ filter: /\/node_modules\/@atproto\/common\/dist\/logger\.js$/ }, () => ({
      contents: `export {createLogger,subsystemLogger} from ${src('logger')}`,
    }))
    b.onLoad({ filter: /\/node_modules\/@atproto\/pds\/dist\/.*\.js$/ }, async ({ path }) => {
      const patch = modules[relative(dist, path)]
      if (patch) return { contents: patch(await readFile(path, 'utf8')) }
    })
  },
}

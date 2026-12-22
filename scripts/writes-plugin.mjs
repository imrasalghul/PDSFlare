import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

// Keep upstream validation, swaps, Merkle tree updates, signing, commit
// limits and event construction. Only multi-write database access changes.
export function writesPlugin() {
  return {
    name: 'worker-repo-writes',
    setup(build) {
      build.onLoad(
        { filter: /\/@atproto\/pds\/dist\/actor-store\/repo\/transactor\.js$/ },
        async ({ path }) => {
          let contents = await readFile(path, 'utf8')
          const replace = (pattern, replacement) => {
            if (!pattern.test(contents)) throw new Error('Review repo batch adapter for ' + path)
            contents = contents.replace(pattern, () => replacement)
          }
          replace(
            /await this\.storage\.cacheRev\(currRoot\.rev\);/,
            'const current = writes.length > 1 ? await readCurrent(this, writes, currRoot.rev) : undefined; if (!current) await this.storage.cacheRev(currRoot.rev);',
          )
          replace(
            /const record = await this\.record\.getRecord\(uri, null, true\);/,
            'const record = current ? current.get(uri.toString()) : await this.record.getRecord(uri, null, true);',
          )
          replace(
            /const repo = await Repo\.load\(this\.storage, currRoot\.cid\);/,
            'const repo = await Repo.load(this.storage, currRoot.cid); if (current) await warmPaths(this, repo.data, writes);',
          )
          replace(
            /await this\.storage\.applyCommit\(commit\);[\s\S]+?await this\.blob\.processWriteBlobs\(commit\.rev, writes\);/,
            'if (writes.length > 1) await applyBatch(this, commit, writes); else { await this.storage.applyCommit(commit); await this.indexWrites(writes, commit.rev); await this.blob.processWriteBlobs(commit.rev, writes); }',
          )
          return {
            contents:
              'import { readCurrent, warmPaths, applyBatch } from ' +
              JSON.stringify(resolve('src/writes/batch.ts')) +
              ';\n' +
              contents,
          }
        },
      )
    },
  }
}

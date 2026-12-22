import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const storage = (file) => JSON.stringify(resolve('src/storage', file + '.ts'))

// Patch only the storage steps. The pinned XRPC handlers retain their
// original scopes, limits, ownership checks and archive validation.
export function storagePlugin() {
  return {
    name: 'worker-storage',
    setup(build) {
      build.onLoad({ filter: /\/@atproto\/xrpc-server\/dist\/util\.js$/ }, async ({ path }) => {
        const source = await readFile(path, 'utf8')
        const pattern = /pipeline\(\[req, \.\.\.transforms\], \(\) => \{ \}\)/
        if (!pattern.test(source)) throw new Error('Review upstream stream decoder for ' + path)
        return {
          contents:
            'import { decodePayload } from ' +
            storage('decoder') +
            ';\n' +
            source.replace(pattern, 'decodePayload(req, transforms)'),
        }
      })
      const filter =
        /\/@atproto\/(?:car\/dist\/lib\/bytes-reader|space\/dist\/space-meta-archive|pds\/dist\/(?:api\/com\/atproto\/(?:(?:repo|space)\/importRepo|space\/(?:import|export)SpaceMeta)|actor-store\/(?:repo\/sql-repo-reader|space\/reader|blob\/transactor)))\.js$/
      build.onLoad({ filter }, async ({ path }) => {
        let contents = await readFile(path, 'utf8')
        const replace = (pattern, replacement) => {
          if (!pattern.test(contents))
            throw new Error('Review upstream storage adapter for ' + path)
          contents = contents.replace(pattern, () => replacement)
        }
        if (path.endsWith('/lib/bytes-reader.js')) {
          // Reject oversized CAR frames before buffering them. Leave room
          // for the CID, staging key and SQLite metadata in an 8 MB row.
          replace(
            /bytes\.push\(byte\[0\]\);/,
            "if (bytes.length >= 8) throw new BadCar('Invalid CAR frame size'); bytes.push(byte[0]);",
          )
          replace(
            /return this\.readFrameData\(frameSize\);/,
            "if (frameSize > 7995904) throw new BadCar('CAR frame exceeds the SQLite row limit'); return this.readFrameData(frameSize);",
          )
          contents =
            "import { InvalidRequestError as BadCar } from '@atproto/xrpc-server';\n" + contents
        } else if (path.endsWith('/space-meta-archive.js')) {
          // Keep the upstream STAR parser and its structural checks. A
          // supplied sink consumes one validated entry at a time.
          replace(/function readSpaceMetaStar\(star\)/, 'function readSpaceMetaStar(star, sink)')
          replace(/policy = value;/, 'policy = value; sink?.begin(value);')
          replace(
            /policyState\.push\(\{ key, value \}\);/,
            'if (sink) await sink.member(key, value); else policyState.push({ key, value });',
          )
          replace(
            /writers\.push\(parseWriter\(key, value\)\);/,
            'if (sink) await sink.writer(parseWriter(key, value)); else writers.push(parseWriter(key, value));',
          )
        } else if (path.endsWith('/space/importSpaceMeta.js')) {
          replace(
            /const archive = await readSpaceMetaStar\(body\)/,
            'await using sink = await SpaceMetaImport.start(auth.credentials.did); const archive = await readSpaceMetaStar(body, sink)',
          )
          replace(
            /await ctx\.spacePolicyManager\.importSpaceMeta\(ref, archive\);/,
            'await sink.publish(ctx.actorStore, ref);',
          )
          contents = 'import { SpaceMetaImport } from ' + storage('space-meta') + ';\n' + contents
        } else if (path.endsWith('/space/exportSpaceMeta.js')) {
          replace(
            /await ctx\.spacePolicyManager\.exportSpaceMeta\(ref\)/,
            'await exportSpaceMeta(ctx.actorStore, ref)',
          )
          replace(
            /byteIterableToStream\(writeSpaceMetaStar\(archive\)\)/,
            'byteIterableToStream(archive)',
          )
          contents = 'import { exportSpaceMeta } from ' + storage('space-meta') + ';\n' + contents
        } else if (path.endsWith('/blob/transactor.js')) {
          replace(
            /await this\.blobstore\.deleteMany\(cids\);/,
            'await this.blobstore.deleteUnreferenced(cids);',
          )
          replace(
            /(?=return \{\s*\$type: 'blob',\s*ref: cid,)/,
            'if (found?.tempKey && found.tempKey !== tempKey) await this.blobstore.releaseReplacedTemp(found.tempKey);\n        ',
          )
        } else if (path.endsWith('/repo/importRepo.js')) {
          replace(
            /const blockMap = new BlockMap\(\);[\s\S]+?(?=\n            }\n            catch \(e_1\))/,
            'await importCar(did, carReader.roots[0], carReader.blocks);',
          )
          contents = 'import { importCar } from ' + storage('car') + ';\n' + contents
        } else if (path.endsWith('/space/importRepo.js')) {
          replace(
            /const \{ commit, records \} = await readRepo\(body\)[^\n]+/,
            "await using staged = await stageStar(did, body, PUBLISHED_COLLECTIONS).catch(err => throwInvalidArchive(err, 'InvalidRepoFile')); const { commit } = staged;",
          )
          replace(
            /const imported = records\.filter\([^\n]+/,
            'const imported = await prepareStar(ctx.actorStore, ref, staged);',
          )
          replace(
            /await actorTxn\.space\.importRepo\(ref, imported\);[\s\S]+?await actorTxn\.space\.applyWrites\(ref, writes\);\s*}\);/,
            "await publishStar(actorTxn.space, ref, imported); }); await imported.collectBlobs().catch(() => console.warn('Could not clean up replaced STAR blobs'));",
          )
          contents =
            'import { stageStar, prepareStar, publishStar } from ' +
            storage('star') +
            ';\n' +
            contents
        } else if (path.endsWith('/repo/sql-repo-reader.js')) {
          replace(
            /return builder\.execute\(\);/,
            "return carPage(this.db.db, builder.clearSelect().select(['cid','repoRev','size']));",
          )
          contents = 'import { carPage } from ' + storage('export') + ';\n' + contents
        } else if (path.endsWith('/space/reader.js')) {
          replace(
            /const rows = await this\.db\.db\s*\.selectFrom\('space_record'\)\s*\.selectAll\(\)\s*\.where\('uri', '>', range\.gt\)[^;]+\.limit\(500\)\s*\.execute\(\);/,
            'const rows = await starPage(this.db.db, range.gt, range.lt);',
          )
          contents = 'import { starPage } from ' + storage('export') + ';\n' + contents
        }
        return { contents }
      })
    },
  }
}

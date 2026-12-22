import { TID } from '@atproto/common'
import { type Cid, parseCid } from '@atproto/lex-data'
import {
  BlockMap,
  MemoryBlockstore,
  MST,
  Repo,
  cborToLexRecord,
  parseDataKey,
  type CarBlock,
} from '@atproto/repo'
import { AtUri, type DidString } from '@atproto/syntax'
import { InvalidRequestError } from '@atproto/xrpc-server'
import { getBacklinks } from 'pds-upstream/actor-store/record/reader.js'
import { ImportStage, stmt } from './import-stage'
import { loadSigningKey } from './keys'

function bytes(value: unknown) {
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  throw new Error('Missing block in CAR')
}

// A CAR is unordered. The upstream reader validates frame CIDs on the way
// in, then an indexed work queue follows only nodes reachable from the root.
// The queue's primary key rejects any MST that revisits a node. Several
// record paths may legitimately share a leaf CID.
async function walkTree(stage: ImportStage, root: Cid) {
  const run = stage.id
  const {
    rows: [row],
  } = await stage.query([
    stmt(
      `
    SELECT content FROM pdsflare_block WHERE run=? AND cid=?
    UNION ALL SELECT content FROM repo_block WHERE cid=? LIMIT 1`,
      run,
      root.toString(),
      root.toString(),
    ),
  ])
  const map = new BlockMap<Cid>()
  map.set(root, bytes(row?.content))
  // Preserve the native handler's error mapping. Missing or malformed
  // commits and tree nodes propagate to XRPC. Leaf parse failures and
  // repeated subtrees are specifically translated to InvalidRequest.
  const repo = await Repo.load(new MemoryBlockstore(map), root)
  await stage.add('node', repo.commit.data.toString())
  await stage.flush()

  for (;;) {
    const nodes = await readPage(stage, 'node')
    if (!nodes.length) return
    for (const node of nodes) {
      const cid = parseCid(String(node.cid))
      const blocks = new BlockMap<Cid>()
      blocks.set(cid, bytes(node.content))
      const entries = await MST.load(new MemoryBlockstore(blocks), cid).getEntries()
      for (const entry of entries) {
        if (entry.isTree()) {
          await stage.add('node', entry.pointer.toString())
        } else {
          const { collection, rkey } = parseDataKey(entry.key)
          const uri = AtUri.make(stage.did, collection, rkey)
          await stage.add('record', uri.toString(), collection, rkey, entry.value.toString(), null)
        }
      }
    }
    await stage.flush(
      stmt(
        `
      UPDATE pdsflare_node SET done=1 WHERE run=? AND cid IN (SELECT value FROM json_each(?))`,
        run,
        JSON.stringify(nodes.map((row) => row.cid)),
      ),
    )
  }
}

// Select a bounded page of identifiers before joining the actual payloads.
// Both the row count and byte budget matter. Many small records should fit
// in one RPC, and a few large ones must never be read as a single archive.
async function readPage(stage: ImportStage, table: 'node' | 'record', cursor = '') {
  const key = table === 'node' ? 'cid' : 'uri'
  const columns = table === 'node' ? 'r.cid' : 'r.cid,r.uri'
  // Native verifyDiff indexes only new or changed records. A diff can reuse
  // existing tree nodes but getAndParseRecord needs every changed leaf in
  // the incoming CAR, even if the CID was already present at another path.
  const where =
    table === 'node'
      ? 'r.done=0'
      : 'r.uri>? AND NOT EXISTS (SELECT 1 FROM record WHERE uri=r.uri AND cid=r.cid)'
  const content = table === 'node' ? 'coalesce(s.content,b.content)' : 's.content'
  const { rows } = await stage.query([
    stmt(
      `
    SELECT p.*, ${content} AS content
    FROM (SELECT batch.*, sum(size) OVER (
            ORDER BY ${key} ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
          ) AS previous
          FROM (SELECT ${columns}, coalesce(length(s.content),b.size,0) AS size
                FROM pdsflare_${table} r
                LEFT JOIN pdsflare_block s ON s.run=r.run AND s.cid=r.cid
                LEFT JOIN repo_block b ON b.cid=r.cid
                WHERE r.run=? AND ${where} ORDER BY r.${key} LIMIT 1024) batch
         ) p
    LEFT JOIN pdsflare_block s ON s.run=? AND s.cid=p.cid
    LEFT JOIN repo_block b ON b.cid=p.cid
    WHERE coalesce(p.previous,0)<1048576 ORDER BY p.${key}`,
      stage.id,
      ...(table === 'node' ? [] : [cursor]),
      stage.id,
    ),
  ])
  return rows
}

async function indexLeaves(stage: ImportStage) {
  let cursor = ''
  for (;;) {
    const leaves = await readPage(stage, 'record', cursor)
    if (!leaves.length) break
    for (const leaf of leaves) {
      cursor = String(leaf.uri)
      const uri = new AtUri(cursor)
      let record
      try {
        record = cborToLexRecord(bytes(leaf.content))
      } catch (cause) {
        throw new InvalidRequestError(
          `Could not parse record at '${uri.collection}/${uri.rkey}'`,
          undefined,
          { cause },
        )
      }
      for (const link of getBacklinks(uri, record)) {
        await stage.add('backlink', cursor, link.path, link.linkTo)
      }
      await stage.links(cursor, record, true)
    }
  }
  await stage.flush()
}

async function snapshot(stage: ImportStage) {
  const {
    rows: [row],
    revision,
  } = await stage.query([
    stmt(
      `
    SELECT r.cid, r.rev FROM pdsflare_actor a
    LEFT JOIN repo_root r ON r.did=? WHERE a.id=1
    AND EXISTS (SELECT 1 FROM pdsflare_import WHERE run=?)`,
      stage.did,
      stage.id,
    ),
  ])
  if (!row) throw new InvalidRequestError('Actor unavailable during import')
  return { revision, cid: row.cid, rev: row.rev }
}

async function publish(stage: ImportStage, root: string, revision: string) {
  const now = new Date().toISOString()
  const rev = TID.nextStr()
  const run = stage.id
  const reachable = `SELECT ? AS cid UNION SELECT cid FROM pdsflare_node WHERE run=?
                     UNION SELECT cid FROM pdsflare_record WHERE run=?`

  // No signing, account mutation or sequencing takes place on import. As
  // upstream does, retain the original signed commit bytes and assign a
  // fresh local index revision. One revision-checked DO transaction publishes
  // everything. A failed or competing write cannot expose a partial index.
  await stage.query(
    [
      stmt(
        `INSERT INTO repo_root(did,cid,rev,indexedAt) VALUES(?,?,?,?)
          ON CONFLICT(did) DO UPDATE SET cid=excluded.cid,rev=excluded.rev,indexedAt=excluded.indexedAt`,
        stage.did,
        root,
        rev,
        now,
      ),
      stmt(`DELETE FROM repo_block WHERE cid NOT IN (${reachable})`, root, run, run),
      stmt(
        `INSERT OR IGNORE INTO repo_block(cid,repoRev,size,content)
          SELECT cid,?,length(content),content FROM pdsflare_block
          WHERE run=? AND cid IN (${reachable})`,
        rev,
        run,
        root,
        run,
        run,
      ),
      stmt(
        `DELETE FROM backlink WHERE uri IN (
          SELECT r.uri FROM record r WHERE NOT EXISTS (
            SELECT 1 FROM pdsflare_record WHERE run=? AND uri=r.uri AND cid=r.cid))`,
        run,
      ),
      stmt(
        'DELETE FROM record WHERE uri NOT IN (SELECT uri FROM pdsflare_record WHERE run=?)',
        run,
      ),
      stmt(
        `INSERT INTO record(uri,collection,rkey,cid,repoRev,indexedAt)
          SELECT uri,collection,rkey,cid,?,? FROM pdsflare_record WHERE run=?
          ON CONFLICT(uri) DO UPDATE SET cid=excluded.cid,repoRev=excluded.repoRev,indexedAt=excluded.indexedAt
          WHERE record.cid<>excluded.cid`,
        rev,
        now,
        run,
      ),
      stmt(
        `INSERT OR IGNORE INTO backlink(uri,path,linkTo)
          SELECT uri,path,linkTo FROM pdsflare_backlink WHERE run=?`,
        run,
      ),
      // Native importRepo calls insertBlobs only. Unlike ordinary writes,
      // replacement imports leave prior links (and their bytes) available.
      // Both record URIs and the SQLite/R2 namespace use the authenticated
      // actor, never an account selected by the incoming commit.
      stmt(
        `INSERT OR IGNORE INTO record_blob(recordUri,blobCid)
          SELECT uri,cid FROM pdsflare_link WHERE run=?`,
        run,
      ),
    ],
    revision,
  )
}

export async function importCar(did: DidString, root: Cid, blocks: AsyncIterable<CarBlock>) {
  // Public publication uses a single DO query in place of actorStore.transact.
  // Fail closed if the actor key is unavailable, just as transact would.
  await loadSigningKey(did)
  await using stage = await ImportStage.start(did)
  const before = await snapshot(stage)
  for await (const { cid, bytes } of blocks) {
    // The parser may return a view into a much larger input buffer. Pass
    // only the frame's bytes across the structured clone boundary.
    await stage.add('block', cid.toString(), Uint8Array.from(bytes))
  }
  await stage.flush()
  await walkTree(stage, root)
  await indexLeaves(stage)
  const after = await snapshot(stage)
  if (before.cid !== after.cid || before.rev !== after.rev) {
    throw new InvalidRequestError('Repo changed during import, retry with the latest repo')
  }
  await publish(stage, root.toString(), after.revision)
}

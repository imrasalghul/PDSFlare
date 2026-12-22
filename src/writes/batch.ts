import { parseCid, type Cid } from '@atproto/lex-data'
import { CidSet, formatDataKey, type MST, WriteOpAction } from '@atproto/repo'
import { InvalidRequestError } from '@atproto/xrpc-server'
import PQueue from 'p-queue'
import type { Backlink } from 'pds-upstream/actor-store/db/index.js'
import { getBacklinks } from 'pds-upstream/actor-store/record/reader.js'
import type { RepoTransactor } from 'pds-upstream/actor-store/repo/transactor.js'
import type { CommitDataWithOps, PreparedWrite } from 'pds-upstream/repo/types.js'
import { deferRepoMutations } from '../driver'

// formatCommit uses only the current CID, including soft-deleted records.
// Keep the same block join as RecordReader.getRecord without returning and
// decoding every previous record body in a separate RPC.
export async function readCurrent(repo: RepoTransactor, writes: PreparedWrite[], rev: string) {
  const db = repo.db.db
  const rows = await db
    .selectFrom('record')
    .innerJoin('repo_block', 'repo_block.cid', 'record.cid')
    .where(
      'record.uri',
      'in',
      writes.map((write) => write.uri.toString()),
    )
    .select(['record.uri', 'record.cid'])
    .execute()
  // A batch often revisits a whole previous commit. Bound this cache by
  // both row count and bytes even when the last revision was a CAR import.
  const recent = await db
    .selectFrom('repo_block')
    .where('repoRev', '=', rev)
    .where('size', '<=', 4096)
    .select(['cid', 'content'])
    .limit(512)
    .execute()
  for (const row of recent) repo.storage.cache.set(parseCid(row.cid), row.content)
  return new Map(rows.map((row) => [row.uri, row]))
}

// A sparse batch in an older repo can cross hundreds of uncached MST
// nodes. Load needed paths and their proof neighbours one level per RPC.
// Limit speculation by both bytes and depth. The upstream MST still
// performs every mutation and lazily loads anything we skipped.
export async function warmPaths(repo: RepoTransactor, root: MST, writes: PreparedWrite[]) {
  if (writes.length < 16) return
  const seen = new CidSet()
  const { cache } = repo.storage
  const keys = writes.map((w) => formatDataKey(w.uri.collection, w.uri.rkey))
  let level = new Map<MST, string[]>([[root, keys]])
  for (let depth = 0; level.size && depth < 16; depth++) {
    const missing = []
    for (const node of level.keys()) {
      node.markVisited(seen)
      if (!cache.has(node.pointer)) missing.push(node.pointer.toString())
    }
    if (missing.length) {
      const rows = await repo.db.db
        .selectFrom('repo_block')
        .where('cid', 'in', missing)
        .where('size', '<=', 4096)
        .select(['cid', 'content'])
        .execute()
      let remaining = 4 * 1024 * 1024 - cache.byteSize
      for (const row of rows) {
        if (row.content.length > remaining) return
        cache.set(parseCid(row.cid), row.content)
        remaining -= row.content.length
      }
    }
    const next = new Map<MST, string[]>()
    for (const [node, paths] of level) {
      if (!cache.has(node.pointer)) continue
      const entries = await node.getEntries()
      for (const key of paths) {
        const i = await node.findGtOrEqualLeafIndex(key)
        const leaf = entries[i]
        const left = entries[i - 1]
        const right = leaf?.isLeaf() && leaf.key === key ? entries[i + 1] : undefined
        for (const child of [left, right]) {
          if (!child?.isTree()) continue
          const targets = next.get(child)
          if (targets) targets.push(key)
          else next.set(child, [key])
        }
      }
    }
    level = next
  }
}

async function indexBatch(repo: RepoTransactor, writes: PreparedWrite[], rev: string) {
  // Within a mixed batch, operations on the same path can depend on their
  // order. Keep the upstream per-operation indexer for those cases.
  if (new Set(writes.map((w) => w.uri.toString())).size !== writes.length) {
    return repo.indexWrites(writes, rev)
  }
  const changed: string[] = []
  const removed: string[] = []
  const records = []
  const links: Backlink[] = []
  for (const write of writes) {
    const uri = write.uri.toString()
    if (write.action !== WriteOpAction.Create) changed.push(uri)
    if (write.action === WriteOpAction.Delete) {
      removed.push(uri)
      continue
    }
    const { collection, rkey } = write.uri
    if (!write.uri.hostname.startsWith('did:') || !collection || !rkey) {
      throw new Error('Invalid indexed record URI')
    }
    records.push({
      uri,
      collection,
      rkey,
      cid: write.cid.toString(),
      repoRev: rev,
      indexedAt: repo.now,
    })
    links.push(...getBacklinks(write.uri, write.record))
  }
  const db = repo.db.db
  if (removed.length) await db.deleteFrom('record').where('uri', 'in', removed).execute()
  if (records.length) {
    await db
      .insertInto('record')
      .values(records)
      .onConflict((oc) =>
        oc.column('uri').doUpdateSet((eb) => ({
          cid: eb.ref('excluded.cid'),
          repoRev: eb.ref('excluded.repoRev'),
          indexedAt: eb.ref('excluded.indexedAt'),
        })),
      )
      .execute()
  }
  if (changed.length) await db.deleteFrom('backlink').where('uri', 'in', changed).execute()
  await repo.record.addBacklinks(links)
}

async function prepareBlobs(repo: RepoTransactor, writes: PreparedWrite[]) {
  // Keep the upstream reachability check across public and space records.
  await repo.blob.deleteDereferencedBlobs(writes)
  const refs = writes.flatMap((w) =>
    w.action === WriteOpAction.Delete
      ? []
      : w.blobs.map((blob) => ({ recordUri: w.uri.toString(), blob })),
  )
  const rows = refs.length
    ? await repo.db.db
        .selectFrom('blob')
        .select(['cid', 'tempKey', 'mimeType', 'size'])
        .where('cid', 'in', [...new Set(refs.map((r) => r.blob.ref.toString()))])
        .where('takedownRef', 'is', null)
        .execute()
    : []
  const stored = new Map(rows.map((row) => [row.cid, row]))
  const promotions = new Map<string, Cid>()
  const associations = []
  for (const { recordUri, blob } of refs) {
    const blobCid = blob.ref.toString()
    const found = stored.get(blobCid)
    if (!found) throw new InvalidRequestError('Could not find blob: ' + blobCid, 'BlobNotFound')
    // As in BlobTransactor.verifyBlobAndMakePermanent, MIME and size
    // checks apply only to pending uploads. Validate every reference
    // before copying anything and promote each unique temporary key once.
    if (found.tempKey) {
      if (blob.mimeType !== found.mimeType) {
        throw new InvalidRequestError(
          `Referenced Mimetype does not match stored blob. Expected: ${found.mimeType}, Got: ${blob.mimeType}`,
          'InvalidMimeType',
        )
      }
      if (blob.size !== found.size) {
        throw new InvalidRequestError(
          `Referenced Size does not match stored blob. Expected: ${found.size}, Got: ${blob.size}`,
          'InvalidSize',
        )
      }
      promotions.set(found.tempKey, blob.ref)
    }
    associations.push({ recordUri, blobCid })
  }
  if (promotions.size) {
    const queue = new PQueue({ concurrency: 2, timeout: 60_000, throwOnTimeout: true })
    const tasks = Array.from(
      promotions,
      ([key, cid]) =>
        () =>
          repo.blobstore.makePermanent(key, cid),
    )
    try {
      await queue.addAll(tasks)
    } finally {
      queue.clear()
    }
  }
  return { associations, promoted: [...promotions.keys()] }
}

export async function applyBatch(
  repo: RepoTransactor,
  commit: CommitDataWithOps,
  writes: PreparedWrite[],
) {
  repo.db.assertTransaction()
  // Complete all reads before queuing the large block statements. The
  // revision-guarded commit includes the entire batch and its events.
  const { associations, promoted } = await prepareBlobs(repo, writes)
  await deferRepoMutations(async () => {
    await repo.storage.applyCommit(commit)
    await indexBatch(repo, writes, commit.rev)
    if (associations.length) {
      await repo.db.db
        .insertInto('record_blob')
        .values(associations)
        .onConflict((oc) => oc.doNothing())
        .execute()
    }
    if (promoted.length) {
      await repo.db.db
        .updateTable('blob')
        .set({ tempKey: null })
        .where('tempKey', 'in', promoted)
        .execute()
    }
  })
}

import { TID } from '@atproto/common'
import { encode } from '@atproto/lex-cbor'
import { cidForCbor, type LexMap } from '@atproto/lex-data'
import { RepoCommit, readRepoStar } from '@atproto/space'
import {
  type DidString,
  type NsidString,
  type RecordKeyString,
  SpaceRef,
  ensureValidDid,
} from '@atproto/syntax'
import { InvalidRequestError } from '@atproto/xrpc-server'
import { sql } from 'kysely'
import type { ActorStore } from 'pds-upstream/actor-store/actor-store.js'
import type { SpaceTransactor } from 'pds-upstream/actor-store/space/transactor.js'
import { events } from 'pds-upstream/events.js'
import { com } from 'pds-upstream/lexicons/index.js'
import { prepareCreate } from 'pds-upstream/repo/prepare.js'
import { areMembersPublished, isPolicyPublished } from 'pds-upstream/space-policy/policy.js'
import { didToRecordKey } from 'pds-upstream/util/did-rkey.js'
import { ImportStage, stmt } from './import-stage'

// The imported archive cannot set policy or membership. Regenerate the
// authority's published records from its own configuration, in upstream
// operation order. All these records are creates because the import drops
// both published collections before publication.
async function stagePublications(
  store: ActorStore,
  stage: ImportStage,
  ref: SpaceRef,
  repo: RepoCommit,
) {
  const did = stage.did
  const space = ref.toString()
  let count = 0
  if (did !== ref.spaceDid) return { count, policy: undefined }
  const policy = await store.read(did, (reader) => reader.space.getActiveSpacePolicy(space))
  async function add(collection: NsidString, rkey: RecordKeyString, record: LexMap) {
    const write = await prepareCreate({ did, space: ref, collection, rkey, record })
    repo.add(collection, rkey, write.cid)
    await stage.add(
      'publication',
      count++,
      write.uri.toString(),
      collection,
      rkey,
      write.cid.toString(),
      encode(write.record),
    )
  }
  if (isPolicyPublished(policy)) {
    await add(com.atproto.space.policy.$type, 'self', com.atproto.space.policy.$build({ policy }))
  }
  if (areMembersPublished(policy)) {
    await stage.flush(
      stmt(
        `
      INSERT INTO pdsflare_member(run,did,read,write)
      SELECT ?,did,read,write FROM memberspace_member WHERE space=?`,
        stage.id,
        space,
      ),
    )
    let cursor = ''
    for (;;) {
      const page = await stage.query([
        stmt(
          `
        SELECT did,read,write FROM pdsflare_member WHERE run=? AND did>? ORDER BY did LIMIT 500`,
          stage.id,
          cursor,
        ),
      ])
      for (const member of page.rows) {
        const id = String(member.did)
        ensureValidDid(id)
        const record = com.atproto.memberspace.member.$build({
          read: !!member.read,
          write: !!member.write,
        })
        await add(com.atproto.memberspace.member.$type, didToRecordKey(id), record)
        cursor = id
      }
      if (page.rows.length < 500) break
    }
  }
  return { count, policy }
}

export async function stageStar(
  did: DidString,
  body: AsyncIterable<Uint8Array>,
  published: readonly string[],
) {
  await using source = await readRepoStar(body)
  const { commit } = source
  const ref = SpaceRef.parse(commit.space)
  const stage = await ImportStage.start(did)
  try {
    const {
      rows: [previous],
    } = await stage.query([stmt('SELECT rev FROM space_repo WHERE space=?', ref.toString())])
    const repo = new RepoCommit()
    // readRepoStar verifies the hash only after the last record. Preserve
    // that failure's precedence over a DID mismatch or a noncanonical
    // encoding. The authenticated actor exclusively owns the staging rows.
    let encodingError: InvalidRequestError | undefined
    for await (const { collection, rkey, record, cid } of source.records) {
      if (commit.repo !== did || encodingError || published.includes(collection)) continue
      const value = encode(record)
      if (!cid.equals(await cidForCbor(value))) {
        encodingError = new InvalidRequestError(
          `Invalid STAR: record is not canonical DRISL at ${collection}/${rkey}`,
          'InvalidRepoFile',
        )
        continue
      }
      repo.add(collection, rkey, cid)
      const uri = ref.recordUri(did, collection, rkey).toString()
      await stage.add('record', uri, collection, rkey, cid.toString(), value)
      await stage.links(uri, record, false)
    }
    await stage.flush()
    return Object.assign(stage, {
      commit,
      repo,
      encodingError,
      previousRev: previous?.rev ?? null,
    })
  } catch (err) {
    await stage[Symbol.asyncDispose]()
    throw err
  }
}

// The original handler checks the DID and all space grants before calling
// this. For a local authority ensureRepo also checks that the space exists
// before examining the canonical encoding of an imported record.
export async function prepareStar(
  store: ActorStore,
  ref: SpaceRef,
  stage: Awaited<ReturnType<typeof stageStar>>,
) {
  const publications = await stagePublications(store, stage, ref, stage.repo)
  if (stage.encodingError) throw stage.encodingError
  await stage.flush()
  return Object.assign(stage, { publications, setHash: stage.repo.setHash.state() })
}

// The reset and any authority publications share the upstream actor
// transaction. A policy write failure rolls back the entire replacement.
export async function publishStar(
  store: SpaceTransactor,
  ref: SpaceRef,
  stage: Awaited<ReturnType<typeof prepareStar>>,
) {
  store.db.assertTransaction()
  const db = store.db.db
  const space = ref.toString()
  const run = stage.id
  const alive = await sql`SELECT 1 FROM pdsflare_import WHERE run=${run}`.execute(db)
  if (!alive.rows.length || store.did !== stage.did) throw new InvalidRequestError('Import expired')
  // Match SpaceTransactor.ensureRepo. An authority cannot revive a deleted
  // space by importing a repo. A writer on another PDS can adopt a new space.
  if (ref.spaceDid === store.did) {
    const policy = await store.getActiveSpacePolicy(space)
    if (JSON.stringify(policy) !== JSON.stringify(stage.publications.policy)) {
      throw new InvalidRequestError('Space policy changed during import')
    }
    if (areMembersPublished(policy)) {
      const members = sql`SELECT did,read,write FROM memberspace_member WHERE space=${space}`
      const staged = sql`SELECT did,read,write FROM pdsflare_member WHERE run=${run}`
      const changed = await sql`SELECT 1 WHERE EXISTS (${members} EXCEPT ${staged})
                                      OR EXISTS (${staged} EXCEPT ${members})`.execute(db)
      if (changed.rows.length)
        throw new InvalidRequestError('Space membership changed during import')
    }
  }
  await store.ensureSpace(ref)
  const state = await store.getRepoState(space)
  if ((state?.rev ?? null) !== stage.previousRev) {
    throw new InvalidRequestError('Space repo changed during import, retry with the latest repo')
  }
  const rev = TID.nextStr(state?.rev ?? undefined)
  const count = stage.publications.count
  const finalRev = count ? TID.nextStr(rev) : rev
  const now = new Date().toISOString()

  await sql`INSERT OR IGNORE INTO pdsflare_unlinked(run,cid)
            SELECT ${run},blobCid FROM space_record_blob
            WHERE recordUri IN (SELECT uri FROM space_record WHERE space=${space})`.execute(db)
  await sql`DELETE FROM space_record_blob
            WHERE recordUri IN (SELECT uri FROM space_record WHERE space=${space})`.execute(db)
  await sql`INSERT INTO space_record_blob(recordUri,blobCid)
            SELECT uri,cid FROM pdsflare_link WHERE run=${run}`.execute(db)
  await sql`DELETE FROM blob WHERE cid IN (SELECT cid FROM pdsflare_unlinked WHERE run=${run})
            AND NOT EXISTS (SELECT 1 FROM record_blob WHERE blobCid=blob.cid)
            AND NOT EXISTS (SELECT 1 FROM space_record_blob WHERE blobCid=blob.cid)`.execute(db)
  await sql`DELETE FROM space_record_oplog WHERE space=${space}`.execute(db)
  await sql`UPDATE space_repo SET setHash=${stage.setHash},rev=${finalRev} WHERE space=${space}`.execute(
    db,
  )
  await sql`DELETE FROM space_record WHERE space=${space}
            AND uri NOT IN (SELECT uri FROM pdsflare_record WHERE run=${run})`.execute(db)
  if (count) {
    await sql`INSERT INTO space_record(space,uri,collection,rkey,cid,value,repoRev,indexedAt)
              SELECT ${space},uri,collection,rkey,cid,value,${finalRev},${now}
              FROM pdsflare_publication WHERE run=${run}`.execute(db)
    await sql`INSERT INTO space_record_oplog(space,rev,idx,collection,rkey,cid,prev)
              SELECT ${space},${finalRev},idx,collection,rkey,cid,NULL
              FROM pdsflare_publication WHERE run=${run}`.execute(db)
    store.db.onCommit(() => events.repoOpsWritten('space', count))
  }
  await sql`INSERT INTO space_record(uri,space,collection,rkey,cid,value,repoRev,indexedAt)
            SELECT uri,${space},collection,rkey,cid,value,${rev},${now} FROM pdsflare_record WHERE run=${run}
            ON CONFLICT(uri) DO UPDATE SET cid=excluded.cid,value=excluded.value,
              repoRev=excluded.repoRev,indexedAt=excluded.indexedAt
            WHERE space_record.cid<>excluded.cid`.execute(db)
}

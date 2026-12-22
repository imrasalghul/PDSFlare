import { encode } from '@atproto/lex-cbor'
import type { LexMap } from '@atproto/lex-data'
import { SPACE_META_VERSION, type SpaceMetaStarMeta, type SpaceMetaWriter } from '@atproto/space'
import { writeStar } from '@atproto/star'
import type { DidString, SpaceRef } from '@atproto/syntax'
import { InvalidRequestError } from '@atproto/xrpc-server'
import { sql } from 'kysely'
import type { ActorStore } from 'pds-upstream/actor-store/actor-store.js'
import type { MemberspaceMember, SpaceWriter } from 'pds-upstream/actor-store/db/index.js'
import { com } from 'pds-upstream/lexicons/index.js'
import { memberStateEntry, parsePolicyState } from 'pds-upstream/space-policy/archive.js'
import { type Policy, parseArchivedPolicy } from 'pds-upstream/space-policy/policy.js'
import { ImportStage } from './import-stage'

// readSpaceMetaStar still checks the archive profile, section order,
// duplicate keys, writer definitions and size limits. Stream its validated
// pairs to the same private staging area as repository imports.
export class SpaceMetaImport implements AsyncDisposable {
  private policy?: Policy
  private policyError?: InvalidRequestError

  static async start(did: DidString) {
    return new SpaceMetaImport(await ImportStage.start(did))
  }

  private constructor(private readonly stage: ImportStage) {}

  // Upstream checks the STAR framing and the caller's authority before
  // reporting policy errors. Retain the first error and let the reader
  // finish the bounded stream. Closing the input early can also interrupt
  // the uploader before it receives the InvalidSpaceMeta response.
  private validate<T>(parse: () => T): T | undefined {
    try {
      return parse()
    } catch (err) {
      if (!(err instanceof InvalidRequestError)) throw err
      this.policyError = err
    }
  }

  begin(policy: LexMap) {
    this.policy = this.validate(() => parseArchivedPolicy(policy))
  }

  async member(key: string, value: LexMap) {
    const { policy } = this
    if (!policy || this.policyError) return
    const member = this.validate(() => parsePolicyState(policy, [{ key, value }])[0])
    if (!member) return
    const { did, access } = member
    await this.stage.add('member', did, Number(access.read), Number(access.write))
  }

  async writer({ did, repoRev, data, spaceRev }: SpaceMetaWriter) {
    if (!this.policy || this.policyError) return
    await this.stage.add('writer', did, repoRev, data, spaceRev)
  }

  async publish(store: ActorStore, ref: SpaceRef) {
    if (this.policyError) throw this.policyError
    const policy = this.policy
    const run = this.stage.id
    const space = ref.toString()
    if (!policy || ref.spaceDid !== this.stage.did) {
      throw new InvalidRequestError('Invalid space metadata', 'InvalidSpaceMeta')
    }
    await this.stage.flush()
    await store.transact(ref.spaceDid, async (actor) => {
      const db = actor.space.db.db
      const alive = await sql`SELECT 1 FROM pdsflare_import WHERE run=${run}`.execute(db)
      if (!alive.rows.length) throw new InvalidRequestError('Import expired')
      await actor.space.createSpace(ref, policy)
      await actor.space.removeAllMembers(space)
      await sql`DELETE FROM space_writer WHERE space=${space}`.execute(db)
      await sql`INSERT INTO memberspace_member(space,did,read,write)
                SELECT ${space},did,read,write FROM pdsflare_member WHERE run=${run}`.execute(db)
      await sql`INSERT INTO space_writer(space,did,repoRev,data,spaceRev,removedAt)
                SELECT ${space},did,repoRev,data,spaceRev,NULL FROM pdsflare_writer WHERE run=${run}`.execute(
        db,
      )
    })
  }

  [Symbol.asyncDispose]() {
    return this.stage[Symbol.asyncDispose]()
  }
}

const utf8 = new TextEncoder()
const pair = (key: string, value: LexMap) => ({ key: utf8.encode(key), value: encode(value) })

export async function exportSpaceMeta(store: ActorStore, ref: SpaceRef) {
  const space = ref.toString()
  const policy = await store.read(ref.spaceDid, (actor) => actor.space.getActiveSpacePolicy(space))
  const meta: SpaceMetaStarMeta = { $type: 'atproto-space-meta', ver: SPACE_META_VERSION, space }
  async function* pairs() {
    yield pair('policy', policy)
    await using handle = await store.openDb(ref.spaceDid)
    const db = handle.db
    if (com.atproto.memberspace.policy.$isTypeOf(policy)) {
      let cursor = ''
      for (;;) {
        // didToRecordKey decodes %3A. Sort by the actual record key since
        // STAR entries in each section must be in strict byte order.
        const { rows } = await sql<MemberspaceMember & { key: string }>`
          SELECT did,read,write,replace(did,'%3A',':') AS key FROM memberspace_member
          WHERE space=${space} AND replace(did,'%3A',':')>${cursor} ORDER BY key LIMIT 500`.execute(
          db,
        )
        for (const { did, read, write, key } of rows) {
          const entry = memberStateEntry({ did, access: { read: !!read, write: !!write } })
          yield pair(entry.key, entry.value)
          cursor = key
        }
        if (rows.length < 500) break
      }
    }
    let cursor = ''
    for (;;) {
      const { rows } = await sql<SpaceWriter>`
        SELECT w.* FROM space_writer w JOIN (
          SELECT did, sum(size) OVER (
            ORDER BY did ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
          ) AS previous FROM (
            SELECT did,length(data) AS size FROM space_writer
            WHERE space=${space} AND did>${cursor} AND removedAt IS NULL ORDER BY did LIMIT 500
          )
        ) p ON p.did=w.did WHERE w.space=${space} AND w.removedAt IS NULL
        AND coalesce(p.previous,0)<1048576 ORDER BY w.did`.execute(db)
      if (!rows.length) break
      for (const { did, repoRev, data, spaceRev } of rows) {
        yield pair('writer/' + did, { repoRev, data, spaceRev })
        cursor = did
      }
    }
  }
  return writeStar(meta, pairs())
}

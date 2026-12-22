import { type LexMap, enumBlobRefs, getBlobCidString, parseCid } from '@atproto/lex-data'
import type { DidString } from '@atproto/syntax'
import { InvalidRequestError } from '@atproto/xrpc-server'
import type { SqlValue, Statement } from '../database'
import { runtime } from '../runtime'
import { R2BlobStore } from './blobs'
import { expectedActor, rememberActor, unavailableActor } from './incarnation'
import { actorLocation } from './keys'

// Each run owns only its intermediate rows. No PDS read path queries these
// tables. The final publish reads them inside a single actor SQLite commit.
// A disconnected upload can lose its finally block, so reap expired runs at
// the start of the next import. Deleting the actor also erases all runs.
const ddl = [
  'CREATE TABLE IF NOT EXISTS pdsflare_import (run TEXT PRIMARY KEY, expires INTEGER NOT NULL)',
  `CREATE TABLE IF NOT EXISTS pdsflare_block (
     run TEXT REFERENCES pdsflare_import(run) ON DELETE CASCADE,
     cid TEXT, content BLOB NOT NULL, PRIMARY KEY(run,cid))`,
  `CREATE TABLE IF NOT EXISTS pdsflare_node (
     run TEXT REFERENCES pdsflare_import(run) ON DELETE CASCADE,
     cid TEXT, done INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(run,cid))`,
  'CREATE INDEX IF NOT EXISTS pdsflare_node_queue ON pdsflare_node(run,done,cid)',
  `CREATE TABLE IF NOT EXISTS pdsflare_record (
     run TEXT REFERENCES pdsflare_import(run) ON DELETE CASCADE,
     uri TEXT, collection TEXT NOT NULL, rkey TEXT NOT NULL, cid TEXT NOT NULL, value BLOB,
     PRIMARY KEY(run,uri))`,
  `CREATE TABLE IF NOT EXISTS pdsflare_link (
     run TEXT REFERENCES pdsflare_import(run) ON DELETE CASCADE,
     uri TEXT, cid TEXT, PRIMARY KEY(run,uri,cid))`,
  `CREATE TABLE IF NOT EXISTS pdsflare_backlink (
     run TEXT REFERENCES pdsflare_import(run) ON DELETE CASCADE,
     uri TEXT, path TEXT, linkTo TEXT NOT NULL, PRIMARY KEY(run,uri,path))`,
  `CREATE TABLE IF NOT EXISTS pdsflare_unlinked (
     run TEXT REFERENCES pdsflare_import(run) ON DELETE CASCADE,
     cid TEXT, PRIMARY KEY(run,cid))`,
  `CREATE TABLE IF NOT EXISTS pdsflare_member (
     run TEXT REFERENCES pdsflare_import(run) ON DELETE CASCADE,
     did TEXT, read INTEGER, write INTEGER, PRIMARY KEY(run,did))`,
  `CREATE TABLE IF NOT EXISTS pdsflare_writer (
     run TEXT REFERENCES pdsflare_import(run) ON DELETE CASCADE,
     did TEXT, repoRev TEXT, data BLOB, spaceRev TEXT, PRIMARY KEY(run,did))`,
  `CREATE TABLE IF NOT EXISTS pdsflare_publication (
     run TEXT REFERENCES pdsflare_import(run) ON DELETE CASCADE,
     idx INTEGER, uri TEXT, collection TEXT, rkey TEXT, cid TEXT, value BLOB,
     PRIMARY KEY(run,idx))`,
]

const inserts = {
  block: 'INSERT OR IGNORE INTO pdsflare_block(run,cid,content)',
  node: 'INSERT INTO pdsflare_node(run,cid)',
  record: 'INSERT INTO pdsflare_record(run,uri,collection,rkey,cid,value)',
  link: 'INSERT OR IGNORE INTO pdsflare_link(run,uri,cid)',
  backlink: 'INSERT OR IGNORE INTO pdsflare_backlink(run,uri,path,linkTo)',
  member: 'INSERT INTO pdsflare_member(run,did,read,write)',
  writer: 'INSERT INTO pdsflare_writer(run,did,repoRev,data,spaceRev)',
  publication: 'INSERT INTO pdsflare_publication(run,idx,uri,collection,rkey,cid,value)',
}

type Table = keyof typeof inserts
const BATCH_ROWS = 1024
const BATCH_BYTES = 1024 * 1024
export const stmt = (sql: string, ...args: SqlValue[]): Statement => ({ sql, args })

export class ImportStage implements AsyncDisposable {
  readonly id = crypto.randomUUID()
  private readonly db
  private readonly pending = new Map<Table, SqlValue[][]>()
  private rows = 0
  private bytes = 0

  private constructor(readonly did: DidString) {
    this.db = runtime().env.DB.getByName(actorLocation(did))
  }

  static async start(did: DidString) {
    const stage = new ImportStage(did)
    await stage.query([
      ...ddl.map((text) => stmt(text)),
      stmt('DELETE FROM pdsflare_import WHERE expires < ?', Date.now()),
      stmt('INSERT INTO pdsflare_import VALUES(?,?)', stage.id, Date.now() + 86400000),
    ])
    return stage
  }

  async query(statements: Statement[], revision?: string) {
    const result = await this.db.query(statements, false, revision, [], expectedActor(this.did))
    if ('error' in result) {
      if (result.code === 'ACTOR_HIDDEN' || result.code === 'ACTOR_STALE') throw unavailableActor()
      if (result.code === 'SQLITE_BUSY_SNAPSHOT') {
        throw new InvalidRequestError('Repo changed during import, retry with the latest repo')
      }
      if (result.code === 'SQLITE_CONSTRAINT_UNIQUE') {
        // A rejected flush is rolled back. Compare just that bounded page
        // with previously accepted nodes to report the repeated CID the
        // native verifier includes in its error, without caching the tree.
        const nodes = this.pending.get('node')
        if (nodes) {
          const cids = nodes.map((row) => String(row[1]))
          const { rows } = await this.query([
            stmt(
              'SELECT cid FROM pdsflare_node WHERE run=? AND cid IN (SELECT value FROM json_each(?))',
              this.id,
              JSON.stringify(cids),
            ),
          ])
          const seen = new Set(rows.map((row) => String(row.cid)))
          for (const cid of cids) {
            if (seen.has(cid))
              throw new InvalidRequestError('invalid MST: node referenced more than once: ' + cid)
            seen.add(cid)
          }
        }
        throw new InvalidRequestError('Invalid archive: repeated record path')
      }
      throw new Error(result.error)
    }
    rememberActor(this.did, result.incarnation)
    return result
  }

  async add(table: Table, ...args: SqlValue[]) {
    let batch = this.pending.get(table)
    if (!batch) this.pending.set(table, (batch = []))
    batch.push([this.id, ...args])
    this.bytes += this.id.length
    for (const arg of args) {
      if (arg instanceof Uint8Array) this.bytes += arg.byteLength
      else if (typeof arg === 'string') this.bytes += arg.length * 2
    }
    if (++this.rows >= BATCH_ROWS || this.bytes >= BATCH_BYTES) await this.flush()
  }

  async links(uri: string, record: LexMap, allowLegacy: boolean) {
    for (const blob of enumBlobRefs(record, { strict: false, allowLegacy })) {
      await this.add('link', uri, getBlobCidString(blob))
    }
  }

  async flush(...extra: Statement[]) {
    const statements: Statement[] = []
    for (const [table, rows] of this.pending) {
      // The SQL bridge splits VALUES groups at SQLite's binding limit.
      const params = '(' + rows[0].map(() => '?').join(',') + ')'
      statements.push({
        sql: inserts[table] + ' VALUES ' + Array(rows.length).fill(params).join(','),
        args: rows.flat(),
      })
    }
    statements.push(...extra)
    if (statements.length) await this.query(statements)
    this.pending.clear()
    this.bytes = this.rows = 0
  }

  // Called only after successful publication. Recheck both public and
  // private ownership, including fresh uploads, before removing R2 bytes.
  async collectBlobs() {
    const store = new R2BlobStore(this.did)
    let cursor = ''
    for (;;) {
      const { rows } = await this.query([
        stmt(
          `
        SELECT cid FROM pdsflare_unlinked u WHERE run=? AND cid>?
        AND NOT EXISTS (SELECT 1 FROM blob b WHERE b.cid=u.cid)
        AND NOT EXISTS (SELECT 1 FROM record_blob r WHERE r.blobCid=u.cid)
        AND NOT EXISTS (SELECT 1 FROM space_record_blob r WHERE r.blobCid=u.cid)
        ORDER BY cid LIMIT 1000`,
          this.id,
          cursor,
        ),
      ])
      if (!rows.length) return
      await store.deleteUnreferenced(rows.map((row) => parseCid(String(row.cid))))
      cursor = String(rows[rows.length - 1].cid)
    }
  }

  async [Symbol.asyncDispose]() {
    await this.query([stmt('DELETE FROM pdsflare_import WHERE run=?', this.id)]).catch(() =>
      console.warn('Archive staging cleanup deferred'),
    )
  }
}

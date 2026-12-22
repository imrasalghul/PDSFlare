import { sql, type Kysely, type SelectQueryBuilder } from 'kysely'
import type { DatabaseSchema, RepoBlock, SpaceRecord } from 'pds-upstream/actor-store/db/index.js'

type Db = Kysely<DatabaseSchema>

// Keep the upstream keyset cursors, but cap bytes as well as rows. Reading
// 500 one-MiB records into a single Durable Object RPC would exhaust both
// the isolate and the RPC. A page always contains at least the first block.
export async function carPage(
  db: Db,
  query: SelectQueryBuilder<
    DatabaseSchema,
    'repo_block',
    Pick<RepoBlock, 'cid' | 'repoRev' | 'size'>
  >,
) {
  const result = await sql<RepoBlock>`
    SELECT b.* FROM repo_block b JOIN (
      SELECT cid, sum(size) OVER (
        ORDER BY repoRev DESC,cid DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
      ) AS previous FROM ${query}
    ) p ON p.cid=b.cid WHERE coalesce(p.previous,0)<1048576
    ORDER BY b.repoRev DESC,b.cid DESC`.execute(db)
  return result.rows
}

export async function starPage(db: Db, gt: string, lt: string) {
  const result = await sql<SpaceRecord>`
    SELECT r.* FROM space_record r JOIN (
      SELECT uri, sum(size) OVER (
        ORDER BY uri ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
      ) AS previous FROM (
        SELECT uri,length(value) AS size FROM space_record
        WHERE uri>${gt} AND uri<${lt} ORDER BY uri LIMIT 500
      )
    ) p ON p.uri=r.uri WHERE coalesce(p.previous,0)<1048576
    ORDER BY r.uri`.execute(db)
  return result.rows
}

import schema from '../../dist/schema.json'
import type { SqlValue } from '../database'
import { createHash } from 'node:crypto'
import { encode } from '@atproto/lex-cbor'

type Role = keyof typeof schema
export type RestoreBatch = { table: string; rows: SqlValue[][] }
export type ReadBatch = { table: string; after: number | null }

function tableInfo(role: Role, table: string) {
  const def = schema[role]
  if (!def.tables.includes(table)) throw new Error('Unknown table')
  const fields = (def.columns as Record<string, string[]>)[table]
  // Both table and field names come from the build-time migration manifest.
  const columns = ['rowid', ...fields.map((f) => '"' + f + '"')].join(',')
  return { columns, width: fields.length + 1 }
}

export function prepareTables(sql: SqlStorage, role: Role) {
  // Called only on first use of a brand-new destination, after checking its
  // persistent write marker. The source includes the native seed rows.
  for (const table of schema[role].tables) sql.exec('DELETE FROM "' + table + '"')
}

function array(row: SqlStorageValue[]): SqlValue[] {
  return row.map((value) => (value instanceof ArrayBuffer ? new Uint8Array(value) : value))
}

export function readRows(sql: SqlStorage, role: Role, { table, after }: ReadBatch) {
  const { columns } = tableInfo(role, table)
  const cursor = sql.exec(
    'SELECT ' +
      columns +
      ' FROM "' +
      table +
      '" ' +
      (after === null ? '' : 'WHERE rowid > ? ') +
      'ORDER BY rowid LIMIT 256',
    ...(after === null ? [] : [after]),
  )
  const rows: SqlValue[][] = []
  let bytes = 0
  for (const row of cursor.raw()) {
    const values = array(row)
    rows.push(values)
    bytes += encode(values).length
    if (bytes >= 1024 * 1024) break
  }
  return rows
}

export function restoreRows(sql: SqlStorage, role: Role, { table, rows }: RestoreBatch) {
  const { columns, width } = tableInfo(role, table)
  if (!rows.length || rows.length > 256) throw new Error('Invalid batch size')
  const insert =
    'INSERT INTO "' +
    table +
    '" (' +
    columns +
    ') VALUES (' +
    Array(width).fill('?').join(',') +
    ') ON CONFLICT(rowid) DO NOTHING'
  let last = -Infinity
  for (const row of rows) {
    if (
      row.length !== width ||
      typeof row[0] !== 'number' ||
      !Number.isSafeInteger(row[0]) ||
      row[0] <= last
    )
      throw new Error('Invalid row')
    last = row[0]
    sql.exec(
      insert,
      ...row.map((val) => (val instanceof Uint8Array ? Uint8Array.from(val).buffer : val)),
    )
  }
  const cursor = sql.exec(
    'SELECT ' + columns + ' FROM "' + table + '" WHERE rowid BETWEEN ? AND ? ORDER BY rowid',
    rows[0][0] as number,
    last,
  )
  const sha = createHash('sha256')
  for (const row of cursor.raw()) sha.update(encode(array(row)))
  return sha.digest('hex')
}

export function statistics(sql: SqlStorage, role: Role) {
  const def = schema[role]
  const counts: Record<string, number> = {}
  for (const table of def.tables)
    counts[table] = sql.exec<{ n: number }>('SELECT count(*) n FROM "' + table + '"').one().n
  const high = def.autoincrement
    ? (sql
        .exec<{ seq: number }>('SELECT seq FROM sqlite_sequence WHERE name=?', def.autoincrement)
        .toArray()[0]?.seq ?? 0)
    : 0
  return { counts, high }
}

export function restoreSequence(sql: SqlStorage, role: Role, high: number) {
  const name = schema[role].autoincrement
  if (!Number.isSafeInteger(high) || high < 0) throw new Error('Invalid high-water mark')
  if (name && high > statistics(sql, role).high) {
    sql.exec('DELETE FROM sqlite_sequence WHERE name=?', name)
    sql.exec('INSERT INTO sqlite_sequence(name,seq) VALUES (?,?)', name, high)
  }
}

// Generate the baseline from the exact upstream migrations. SQLite native
// extensions run on the build host only. Never open an operator's live data.
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import SQLite from 'better-sqlite3'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const dist = fileURLToPath(new URL('.', import.meta.resolve('@atproto/pds')))
export const dbs = {
  directory: 'account-manager',
  actor: 'actor-store',
  sequencer: 'sequencer',
  cache: 'did-cache',
}
export async function schema() {
  const directory = await mkdtemp(join(tmpdir(), 'pdsflare-schema-'))
  try {
    const result = {}
    for (const [key, module] of Object.entries(dbs)) {
      const { getDb, getMigrator } = await import(pathToFileURL(join(dist, module, 'db/index.js')))
      const filename = join(directory, key)
      const db = key === 'actor' ? getDb(filename, { create: true }) : getDb(filename)
      try {
        await getMigrator(db).migrateToLatestOrThrow()
      } finally {
        await db.close()
      }
      const sqlite = new SQLite(filename, { readonly: true })
      try {
        const rows = sqlite
          .prepare(
            "SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid",
          )
          .all()
        const tables = rows.filter((x) => x.type === 'table').map((x) => x.name)
        const seeds = tables.flatMap((t) =>
          sqlite
            .prepare(`SELECT * FROM "${t}"`)
            .all()
            .map((row) => {
              if (t === 'kysely_migration') row.timestamp = '1970-01-01T00:00:00.000Z'
              return { table: t, row }
            }),
        )
        const columns = Object.fromEntries(
          tables.map((table) => [
            table,
            sqlite.pragma('table_info("' + table + '")').map((r) => r.name),
          ]),
        )
        const autoincrement = rows.find(
          (r) => r.type === 'table' && /AUTOINCREMENT/i.test(r.sql),
        )?.name
        result[key] = {
          ddl: rows.map((r) => r.sql),
          tables,
          columns,
          seeds,
          autoincrement: autoincrement ?? null,
        }
      } finally {
        sqlite.close()
      }
    }
    await mkdir('dist', { recursive: true })
    await writeFile('dist/schema.json', JSON.stringify(result, null, 2) + '\n')
    return result
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
if (import.meta.main) await schema()

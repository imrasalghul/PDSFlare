import { mkdir, writeFile, stat } from 'node:fs/promises'
import { createWriteStream } from 'node:fs'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { isDeepStrictEqual } from 'node:util'
import SQLite from 'better-sqlite3'
import { ensureValidDid } from '@atproto/syntax'
import { stats, databases, actorPath, filenames, blobPath, reserved, snapshot } from './source.mjs'
import { summary } from './import.mjs'
import schema from '../../dist/schema.json' with { type: 'json' }

async function write(file, data) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  await writeFile(file, data, { mode: 0o600, flag: 'wx' })
}
async function backupDb(file, address, send) {
  const db = new SQLite(file)
  const def = schema[address.db]
  try {
    for (const ddl of def.ddl) db.exec(ddl)
    const baseline = await send('stats', address)
    for (const [table, fields] of Object.entries(def.columns)) {
      if (!baseline.counts[table]) continue
      const insert = db.prepare(
        'INSERT INTO "' +
          table +
          '" (rowid,' +
          fields.map((f) => '"' + f + '"').join(',') +
          ') VALUES (' +
          Array(fields.length + 1)
            .fill('?')
            .join(',') +
          ')',
      )
      const store = db.transaction((rows) => {
        for (const row of rows) insert.run(...row)
      })
      let after = null,
        count = 0
      while (count < baseline.counts[table]) {
        const rows = await send('rows', { ...address, table, after })
        if (!rows.length) throw new Error('Incomplete backup of ' + table)
        store(rows)
        after = rows.at(-1)[0]
        count += rows.length
      }
    }
    if (def.autoincrement && baseline.high > 0) {
      db.prepare('DELETE FROM sqlite_sequence WHERE name=?').run(def.autoincrement)
      db.prepare('INSERT INTO sqlite_sequence(name,seq) VALUES (?,?)').run(
        def.autoincrement,
        baseline.high,
      )
    }
    if (!isDeepStrictEqual(stats(db, address.db), baseline))
      throw new Error('Backup count or sequence mismatch')
    if (address.db === 'directory') return db.prepare('SELECT did FROM actor').pluck().all()
  } finally {
    db.close()
  }
}

// Always create a new directory. The marker remains on error so an interrupted
// download cannot be mistaken for a complete, validated fallback.
export async function backup(root, send, { previousSigners } = {}) {
  await mkdir(root, { mode: 0o700 })
  const marker = join(root, '.incomplete')
  await write(marker, 'Snapshot in progress\n')
  let dids = []
  for (const [role, file] of Object.entries(databases)) {
    const result = await backupDb(join(root, file), { db: role }, send)
    if (role === 'directory') dids = result
  }
  for (const did of dids) {
    const secrets = await send('getKeys', { db: 'actor', did })
    if (!secrets) continue
    const folder = actorPath(root, did)
    for (const [key, file] of Object.entries(filenames))
      if (secrets[key]) await write(join(folder, file), secrets[key])
    await backupDb(join(folder, 'store.sqlite'), { db: 'actor', did }, send)
  }
  let afterKind = '',
    afterName = ''
  for (;;) {
    const rows = await send('reservations', { afterKind, afterName })
    for (const { kind, name, bytes } of rows) {
      ensureValidDid(name)
      if (!Object.hasOwn(reserved, kind)) throw new Error('Invalid reservation')
      await write(join(root, 'actors', reserved[kind], name), bytes)
      afterKind = kind
      afterName = name
    }
    if (rows.length < 100) break
  }
  let cursor
  do {
    const page = await send('list', cursor ? { cursor } : {})
    for (const { key, size } of page.keys) {
      const [area, did, name, ...rest] = key.split('/')
      if (rest.length) throw new Error('Unexpected R2 prefix. Use a dedicated PDS bucket.')
      const file = blobPath(root, area, did, name)
      await mkdir(dirname(file), { recursive: true, mode: 0o700 })
      const stream = await send('get', { area, did, name })
      await pipeline(stream, createWriteStream(file, { mode: 0o600, flags: 'wx' }))
      if ((await stat(file)).size !== size) throw new Error('Backup blob size mismatch')
    }
    cursor = page.cursor
  } while (cursor)
  const result = await snapshot(
    root,
    async (copy) => {
      // Recheck the directory's deletion fence after the last blob and local
      // verification. A late removal must leave the export marked incomplete.
      const live = await send('stats', { db: 'directory' })
      const directory = copy.databases.find((db) => db.role === 'directory')
      if (!isDeepStrictEqual(live, directory.summary))
        throw new Error('Directory changed during backup')
      return summary(copy)
    },
    { verifyingBackup: true, previousSigners },
  )
  const { unlink } = await import('node:fs/promises')
  await unlink(marker)
  return result
}

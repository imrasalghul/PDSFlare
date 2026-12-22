import { createHash } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { copyFile, stat, lstat, mkdtemp, readFile, rm, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import SQLite from 'better-sqlite3'
import { Secp256k1Keypair, P256Keypair } from '@atproto/crypto'
import { ensureValidDid } from '@atproto/syntax'
import { parseCid, SHA512_HASH_CODE } from '@atproto/lex-data'
import { encode, decode } from '@atproto/lex-cbor'
import { ReadableBlockstore, Repo, verifyCommitSig } from '@atproto/repo'
import { dbs, dist } from '../schema.mjs'
import schema from '../../dist/schema.json' with { type: 'json' }

export const databases = {
  directory: 'account.sqlite',
  cache: 'did_cache.sqlite',
  sequencer: 'sequencer.sqlite',
}
export const folders = { blocks: '', tmp: 'tempt', quarantine: 'quarantine' }
export const reserved = { signing: 'reserved_keys', kem: 'reserved_kem_keys' }
export const filenames = { signing: 'key', kem: 'kem_key', plc: 'did-op' }
export const sha = () => createHash('sha256')
export function actorPath(root, did) {
  ensureValidDid(did)
  return join(root, 'actors', sha().update(did).digest('hex').slice(0, 2), did)
}
export function blobPath(root, area, did, name) {
  ensureValidDid(did)
  if (!Object.hasOwn(folders, area)) throw new Error('Unexpected blob area')
  if (area === 'tmp') {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(name)) throw new Error('Invalid temp key')
  } else parseCid(name)
  return join(root, 'blocks', folders[area], did, name)
}

export async function digest(stream, cid) {
  const expected = cid ? parseCid(cid).multihash : null
  const hash = createHash(expected?.code === SHA512_HASH_CODE ? 'sha512' : 'sha256')
  for await (const chunk of stream) hash.update(chunk)
  const result = hash.digest()
  if (expected && !result.equals(expected.digest))
    throw new Error('Blob content does not match its CID')
  return result.toString('hex')
}
async function maybe(file) {
  const info = await lstat(file).catch((e) => {
    if (e.code !== 'ENOENT') throw e
  })
  if (info && !info.isFile()) throw new Error('Expected a regular snapshot file')
  return info
}
async function names(dir) {
  const info = await lstat(dir).catch((e) => {
    if (e.code !== 'ENOENT') throw e
  })
  if (!info) return []
  if (!info.isDirectory()) throw new Error('Expected a real snapshot directory')
  return (await readdir(dir)).sort()
}
async function readSecret(file) {
  if (await maybe(file)) return new Uint8Array(await readFile(file))
}
export function stats(db, role) {
  const { autoincrement, tables } = schema[role]
  return {
    counts: Object.fromEntries(
      tables.map((t) => [t, db.prepare('SELECT count(*) n FROM "' + t + '"').get().n]),
    ),
    high: autoincrement
      ? (db.prepare('SELECT seq FROM sqlite_sequence WHERE name=?').get(autoincrement)?.seq ?? 0)
      : 0,
  }
}

// Read by CID directly from the offline copy. Walking the MST in addition to
// hashing extant blocks detects missing nodes, missing leaves and stale indexes.
async function checkRepository(db, did, signing, previousSigners) {
  const pair = await Secp256k1Keypair.import(signing)
  const block = db.prepare('SELECT content FROM repo_block WHERE cid=?')
  const indexed = db.prepare('SELECT cid FROM record WHERE uri=?')
  const storage = new (class extends ReadableBlockstore {
    async getBytes(cid) {
      return block.get(cid.toString())?.content ?? null
    }
  })()
  let count = 0
  for (const root of db.prepare('SELECT * FROM repo_root').all()) {
    const bytes = block.get(root.cid)?.content
    if (!bytes) throw new Error('Missing commit block')
    const commit = decode(bytes)
    if (root.did !== did || commit.did !== did) throw new Error('Repository DID mismatch')
    // importRepo assigns a local index revision while keeping the exact CAR
    // commit, which can predate a key rotation. Never replace signed bytes.
    if (!(await verifyCommitSig(commit, pair.did()))) {
      const previous = previousSigners[did]
      if (
        previous?.cid !== root.cid ||
        !previous.key?.startsWith('did:key:') ||
        !(await verifyCommitSig(commit, previous.key))
      ) {
        throw new Error(
          'Repository signing key mismatch for ' +
            did +
            ' at ' +
            root.cid +
            '. Check the current key and any previous CAR signer.',
        )
      }
    }
    const repo = await Repo.load(storage, parseCid(root.cid))
    for await (const { collection, rkey, cid } of repo.walkRecords()) {
      if (indexed.get('at://' + did + '/' + collection + '/' + rkey)?.cid !== cid.toString())
        throw new Error('Record index differs from repository tree')
      count++
    }
  }
  if (count !== db.prepare('SELECT COUNT(*) AS n FROM record').get().n)
    throw new Error('Repository record count mismatch')
}

async function prepareDb(dir, file, role, did, signing, previousSigners) {
  const info = await maybe(file)
  if (!info) throw new Error('Missing ' + role + ' database')
  const dest = join(dir, role + (did ?? '') + '.sqlite')
  const copy = async (path) => copyFile(file + path, dest + path, constants.COPYFILE_FICLONE)
  const wal = await maybe(file + '-wal')
  await copy('')
  if (wal?.size) await copy('-wal')
  const final = await stat(file)
  const endWal = await maybe(file + '-wal')
  if (
    final.size !== info.size ||
    final.mtimeMs !== info.mtimeMs ||
    wal?.mtimeMs !== endWal?.mtimeMs ||
    wal?.size !== endWal?.size
  )
    throw new Error('Source is changing. Stop native writes and take an offline snapshot.')
  const old = new SQLite(dest, { readonly: true })
  let prior
  try {
    prior = old.prepare('SELECT name,timestamp FROM kysely_migration').all()
  } finally {
    old.close()
  }
  const { getDb, getMigrator } = await import(join(dist, dbs[role], 'db/index.js'))
  const temp = getDb(dest)
  try {
    await getMigrator(temp).migrateToLatestOrThrow()
  } finally {
    await temp.close()
  }
  const db = new SQLite(dest)
  try {
    if (db.pragma('integrity_check', { simple: true }) !== 'ok')
      throw new Error('SQLite integrity check failed for ' + role)
    const pages =
      db.pragma('page_count', { simple: true }) - db.pragma('freelist_count', { simple: true })
    if (pages * db.pragma('page_size', { simple: true }) > 10_000_000_000) {
      throw new Error('The ' + role + ' database exceeds the per-object 10 GB storage limit')
    }
    const def = schema[role]
    const tables = db
      .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((x) => x.name)
    if (tables.some((x) => !def.tables.includes(x)))
      throw new Error('Unknown ' + role + ' tables. Aborting to prevent data loss.')
    for (const [table, fields] of Object.entries(def.columns)) {
      const actual = db.pragma('table_info("' + table + '")').map((c) => c.name)
      if (actual.length !== fields.length || actual.some((f) => !fields.includes(f)))
        throw new Error('Schema difference for ' + role + '/' + table)
    }
    // Kysely orders executed migrations by timestamp before comparing names.
    // Keep the original history and assign deterministic, increasing times
    // after that history to new migrations on this disposable copy only.
    const existing = new Set(prior.map((row) => row.name))
    let last = prior.reduce((time, row) => Math.max(time, Date.parse(row.timestamp)), 0)
    const stamp = db.prepare('UPDATE kysely_migration SET timestamp=? WHERE name=?')
    for (const row of db.prepare('SELECT name FROM kysely_migration ORDER BY name').all()) {
      if (!existing.has(row.name)) stamp.run(new Date(++last).toISOString(), row.name)
    }
    if (role === 'actor') {
      await checkRepository(db, did, signing, previousSigners)
      for (const block of db.prepare('SELECT cid,content FROM repo_block').iterate()) {
        const mh = parseCid(block.cid).multihash
        if (
          !createHash(mh.code === SHA512_HASH_CODE ? 'sha512' : 'sha256')
            .update(block.content)
            .digest()
            .equals(mh.digest)
        )
          throw new Error('Invalid repository block')
      }
    }
    const summary = stats(db, role)
    const hash = sha()
    for (const batch of batches(db, role)) hash.update(batch.table).update(batch.checksum)
    return { role, did, path: dest, summary, hash: hash.digest('hex') }
  } finally {
    db.close()
  }
}

export function* batches(db, role) {
  for (const [table, fields] of Object.entries(schema[role].columns)) {
    let rows = [],
      size = 0,
      hash = sha()
    const sql =
      'SELECT rowid,' +
      fields.map((f) => '"' + f + '"').join(',') +
      ' FROM "' +
      table +
      '" ORDER BY rowid'
    for (const row of db.prepare(sql).raw().iterate()) {
      const bytes = encode(row)
      if (bytes.length >= 8_000_000)
        throw new Error('Durable SQLite row limit exceeded for ' + role + '/' + table)
      // A single SQLite row can exceed the transport's batching target.
      // Send it on its own, without first emitting an invalid empty page.
      if (rows.length && (size + bytes.length > 2 * 1024 * 1024 || rows.length === 256)) {
        yield { table, rows, checksum: hash.digest('hex') }
        rows = []
        hash = sha()
        size = 0
      }
      hash.update(bytes)
      size += bytes.length
      rows.push(row)
    }
    if (rows.length) yield { table, rows, checksum: hash.digest('hex') }
  }
}

export async function snapshot(root, fn, { verifyingBackup = false, previousSigners = {} } = {}) {
  if (!(await lstat(root)).isDirectory()) throw new Error('Expected an offline snapshot directory')
  if (!verifyingBackup && (await maybe(join(root, '.incomplete'))))
    throw new Error('Snapshot was interrupted')
  const dir = await mkdtemp(join(tmpdir(), 'pdsflare-offline-'))
  const manifest = sha()
  const databasesToMove = [],
    actors = [],
    reservations = [],
    blobs = []
  try {
    for (const [role, file] of Object.entries(databases)) {
      const info = await prepareDb(dir, join(root, file), role)
      databasesToMove.push(info)
      manifest.update(role).update(info.hash).update(JSON.stringify(info.summary))
    }
    const directory = new SQLite(databasesToMove[0].path, { readonly: true })
    try {
      const required = new Set(
        directory
          .prepare(
            'select did from repo_root union select did from actor where deactivatedAt is null',
          )
          .all()
          .map((a) => a.did),
      )
      const dids = new Set(
        directory
          .prepare('select did from actor')
          .all()
          .map((a) => a.did),
      )
      const parent = join(root, 'actors')
      const shards = await names(parent)
      // Since 0.7.2 an empty hidden DID directory can itself be the only
      // durable record of a deletion. Never skip a claim or resurrect data.
      const cleanup = new Set(['deleted', 'removing'])
      for (const folder of cleanup) {
        if ((await names(join(parent, folder))).length)
          throw new Error(
            'Pending account deletion in actors/' +
              folder +
              '. Finish native cleanup and take a new offline snapshot.',
          )
      }
      for (const shard of shards) {
        if (cleanup.has(shard)) continue
        if (Object.values(reserved).includes(shard) || shard === '.DS_Store') continue
        if (!/^[a-f0-9]{2}$/.test(shard)) throw new Error('Unknown actor shard')
        for (const did of await names(join(parent, shard))) {
          const path = actorPath(root, did)
          if (path !== join(parent, shard, did) || !dids.has(did))
            throw new Error('Mismatched actor location or orphaned actor')
          if (!(await lstat(path)).isDirectory()) throw new Error('Invalid actor directory')
          const secret = {}
          for (const [kind, file] of Object.entries(filenames)) {
            const data = await readSecret(join(path, file))
            if (data) secret[kind] = data
          }
          if (!secret.signing) throw new Error('Missing actor signing key')
          if (secret.kem) await P256Keypair.import(secret.kem)
          const info = await prepareDb(
            dir,
            join(path, 'store.sqlite'),
            'actor',
            did,
            secret.signing,
            previousSigners,
          )
          manifest
            .update(did)
            .update(encode(secret))
            .update(info.hash)
            .update(JSON.stringify(info.summary))
          databasesToMove.push(info)
          actors.push({ did, secret })
          required.delete(did)
        }
      }
      if (required.size)
        throw new Error('Missing ' + required.size + ' actor databases referenced by the directory')
      for (const [kind, folder] of Object.entries(reserved))
        for (const name of await names(join(parent, folder))) {
          ensureValidDid(name)
          const data = await readSecret(join(parent, folder, name))
          const pair = await (kind === 'signing' ? Secp256k1Keypair : P256Keypair).import(data)
          if (name.startsWith('did:key:') && name !== pair.did())
            throw new Error('Reserved key mismatch')
          manifest.update(kind).update(name).update(data)
          reservations.push({ kind, name, data })
        }
    } finally {
      directory.close()
    }
    const present = new Map()
    for (const [area, folder] of Object.entries(folders)) {
      const base = join(root, 'blocks', folder)
      for (const did of await names(base)) {
        if (!folder && (did === 'tempt' || did === 'quarantine')) continue
        if (did === '.DS_Store') continue
        ensureValidDid(did)
        for (const name of await names(join(base, did))) {
          const file = blobPath(root, area, did, name)
          const { size } = await maybe(file)
          const hash = await digest(createReadStream(file), area === 'tmp' ? undefined : name)
          blobs.push({ file, did, area, name, size, hash })
          present.set([area, did, name].join('/'), { size, hash, file })
          manifest.update(encode([area, did, name, size, hash]))
        }
      }
    }
    for (const actor of databasesToMove.filter((a) => a.role === 'actor')) {
      const db = new SQLite(actor.path, { readonly: true })
      try {
        for (const blob of db.prepare('select cid,tempKey,takedownRef,size from blob').iterate()) {
          const area = blob.tempKey ? 'tmp' : blob.takedownRef ? 'quarantine' : 'blocks'
          const entry = present.get([area, actor.did, blob.tempKey || blob.cid].join('/'))
          if (!entry) throw new Error('Missing ' + area + ' file referenced by blob metadata')
          if (entry.size !== blob.size) throw new Error('Blob size does not match its metadata')
          if (area === 'tmp') {
            const expected = parseCid(blob.cid).multihash
            if (expected.code === SHA512_HASH_CODE)
              await digest(createReadStream(entry.file), blob.cid)
            else if (!Buffer.from(expected.digest).equals(Buffer.from(entry.hash, 'hex')))
              throw new Error('Pending upload does not match its CID')
          }
        }
      } finally {
        db.close()
      }
    }
    return await fn({
      id: manifest.digest('hex'),
      databases: databasesToMove,
      actors,
      reservations,
      blobs,
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

import SQLite from 'better-sqlite3'
import { batches, digest } from './source.mjs'
import { encode } from '@atproto/lex-cbor'
import { open } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'

const PART = 6 * 1024 * 1024
async function upload(call, { area, did, name, file, size, hash }) {
  const key = { area, did, name }
  const fd = await open(file, 'r')
  try {
    const read = async (offset) => {
      const buf = Buffer.alloc(Math.min(size - offset, PART))
      let bytes = 0
      while (bytes < buf.length) {
        const { bytesRead } = await fd.read(buf, bytes, buf.length - bytes, offset + bytes)
        if (!bytesRead) throw new Error('Unexpected end of blob')
        bytes += bytesRead
      }
      return buf
    }
    if (size <= PART) await call('put', { ...key, data: await read(0) })
    else {
      const uploadId = await call('create', key)
      try {
        const parts = []
        for (let i = 0; i < size; i += PART)
          parts.push(
            await call('part', { ...key, uploadId, part: parts.length + 1, data: await read(i) }),
          )
        await call('complete', { ...key, uploadId, parts })
      } catch (err) {
        await call('abort', { ...key, uploadId }).catch(() => {})
        throw err
      }
    }
    if ((await digest(await call('get', key), area === 'tmp' ? undefined : name)) !== hash)
      throw new Error('R2 readback mismatch')
  } finally {
    await fd.close()
  }
}

export function summary(snapshot) {
  return {
    actors: snapshot.actors.length,
    databases: snapshot.databases.length,
    reservations: snapshot.reservations.length,
    rows: snapshot.databases.reduce(
      (n, db) => n + Object.values(db.summary.counts).reduce((a, b) => a + b, 0),
      0,
    ),
    blobs: snapshot.blobs.length,
    blobBytes: snapshot.blobs.reduce((n, b) => n + b.size, 0),
  }
}

export async function restore(snapshot, send) {
  const { id, databases, reservations, blobs, actors } = snapshot
  const call = (op, params) => send(op, { id, ...params })
  const address = ({ role, did }) => ({ db: role, ...(did ? { did } : {}) })
  if ((await call('start')) === 'complete') return summary(snapshot)
  for (const info of databases) {
    const location = address(info)
    await call('open', location)
    const db = new SQLite(info.path, { readonly: true })
    try {
      for (const { table, rows, checksum } of batches(db, info.role)) {
        const result = await call('write', { ...location, table, rows })
        if (result !== checksum)
          throw new Error('Row verification failed for ' + info.role + '/' + table)
      }
    } finally {
      db.close()
    }
    const result = await call('verify', { ...location, high: info.summary.high })
    if (!isDeepStrictEqual(result, info.summary))
      throw new Error('Count or sequence mismatch in ' + info.role)
  }
  for (const { did, secret } of actors) {
    const returned = await call('keys', { db: 'actor', did, secrets: secret })
    if (!Buffer.from(encode(returned)).equals(encode(secret)))
      throw new Error('Actor key readback failed')
  }
  for (const reservation of reservations) await call('reserve', reservation)
  for (const blob of blobs) await upload(call, blob)
  // Finalize the directory last. Until this succeeds normal startup fails
  // closed, even if a deployment accidentally disables maintenance mode.
  for (const info of databases.toReversed()) await call('finish', address(info))
  return summary(snapshot)
}

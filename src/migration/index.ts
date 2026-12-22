// Offline maintenance protocol. The public server never handles these requests.
// The operator supplies no SQL, filesystem paths, or arbitrary object names.
import { createHmac, timingSafeEqual } from 'node:crypto'
import { decode, encode, type LexValue } from '@atproto/lex-cbor'
import { ensureValidDid } from '@atproto/syntax'
import {
  exportActorSecrets,
  importActorSecrets,
  exportReservations,
  importReservation,
  type ActorSecrets,
} from '../storage/keys'
import { blobPath } from '../storage/blobs'
import type { RestoreBatch, ReadBatch } from './tables'

export function authorized(request: Request, env: Env) {
  const url = new URL(request.url)
  if (url.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
    return false
  const token = env.PDS_MAINTENANCE_SECRET
  const header = request.headers.get('authorization')
  if (!token || !/^[0-9a-f]{64}$/.test(token) || !header || !/^Bearer [0-9a-f]{64}$/.test(header))
    return false
  return timingSafeEqual(Buffer.from(token), Buffer.from(header.slice(7)))
}

const headers = { 'content-type': 'application/cbor', 'cache-control': 'no-store' }
function reply(value: LexValue = true) {
  return new Response(Uint8Array.from(encode(value)), { headers })
}
type Command = {
  op: string
  id: string
  db: string
  high: number
  did: string
  area: 'blocks' | 'tmp' | 'quarantine'
  name: string
  part: number
  data: Uint8Array
  uploadId: string
  parts: R2UploadedPart[]
  cursor?: string
  kind: 'signing' | 'kem'
  secrets: ActorSecrets
  afterName?: string
  afterKind?: string
  challenge: string
} & RestoreBatch &
  ReadBatch

export async function transfer(request: Request, env: Env) {
  if (request.method !== 'POST' || request.headers.get('content-type') !== 'application/cbor')
    return new Response(null, { status: 400 })
  const length = Number(request.headers.get('content-length'))
  if (!length || length > 9 * 1024 * 1024) return new Response(null, { status: 413 })
  const args = decode(new Uint8Array(await request.arrayBuffer())) as unknown as Command
  const { op, id, db, did, area, name } = args
  const directory = env.DB.getByName('directory')
  let target = directory
  if (db === 'actor') {
    ensureValidDid(did)
    target = env.DB.getByName('actor:' + did)
  } else if (db === 'cache' || db === 'sequencer') target = env.DB.getByName(db)
  else if (db && db !== 'directory') throw new Error('Invalid database')
  const bucket = env.BLOBS
  const key = () => blobPath(did, area, name)
  if (op === 'identity') {
    const proof = createHmac('sha256', env.PDS_MAINTENANCE_SECRET!)
      .update(
        JSON.stringify([
          args.challenge,
          env.PDS_HOSTNAME,
          env.PDS_JWT_SECRET,
          env.PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX ?? env.PDS_PLC_ROTATION_KEY_KMS_KEY_ID,
          env.PDS_DPOP_SECRET ?? null,
        ]),
      )
      .digest('hex')
    return reply({ proof, mode: env.PDS_MAINTENANCE_MODE })
  }
  if (env.PDS_MAINTENANCE_MODE === 'import') {
    if (op === 'start') {
      if (await directory.available()) {
        if (await directory.importFinished(id)) return reply('complete')
        if ((await bucket.list({ limit: 1 })).objects.length) throw new Error('Nonempty bucket')
      }
      await directory.beginImport(id)
      return reply()
    }
    await directory.requireImport(id)
    switch (op) {
      case 'open':
        await target.beginImport(id)
        return reply()
      case 'write':
        return reply(await target.restoreBatch(id, { table: args.table, rows: args.rows }))
      case 'verify':
        return reply({ ...(await target.restoreHigh(id, args.high)) })
      case 'finish':
        await target.finishImport(id)
        return reply()
      case 'keys': {
        if (db !== 'actor') throw new Error('Expected actor')
        await target.requireImport(id)
        await importActorSecrets(did, args.secrets)
        const secrets = await exportActorSecrets(did)
        return reply({ ...secrets })
      }
      case 'reserve':
        await importReservation(args.kind, name, args.data)
        return reply()
      case 'put':
        await bucket.put(key(), args.data)
        return reply()
      case 'create':
        return reply((await bucket.createMultipartUpload(key())).uploadId)
      case 'part': {
        const part = await bucket
          .resumeMultipartUpload(key(), args.uploadId)
          .uploadPart(args.part, args.data)
        return reply({ partNumber: part.partNumber, etag: part.etag })
      }
      case 'complete':
        await bucket.resumeMultipartUpload(key(), args.uploadId).complete(args.parts)
        return reply()
      case 'abort':
        await bucket.resumeMultipartUpload(key(), args.uploadId).abort()
        return reply()
    }
  } else if (env.PDS_MAINTENANCE_MODE === 'backup' && (await directory.available())) {
    switch (op) {
      case 'stats':
        return reply({ ...(await target.backupInfo()) })
      case 'rows':
        return reply(await target.backupBatch({ table: args.table, after: args.after }))
      case 'getKeys': {
        if (db !== 'actor') throw new Error('Expected actor')
        ensureValidDid(did)
        const result = await target.query([{ sql: 'select id from pdsflare_actor', args: [] }])
        if ('error' in result) throw new Error('Actor read failed')
        return result.rows.length ? reply({ ...(await exportActorSecrets(did)) }) : reply(null)
      }
      case 'reservations': {
        const entries = []
        for await (const entry of exportReservations(args.afterKind, args.afterName)) {
          entries.push({ ...entry })
          if (entries.length === 100) break
        }
        return reply(entries)
      }
      case 'list': {
        const page = await bucket.list({ limit: 500, cursor: args.cursor })
        return reply({
          keys: page.objects.map((obj) => ({ key: obj.key, size: obj.size })),
          cursor: page.truncated ? page.cursor : null,
        })
      }
    }
  } else throw new Error('Maintenance unavailable')
  if (op === 'get') {
    const obj = await bucket.get(key())
    if (!obj) return new Response(null, { status: 404 })
    return new Response(obj.body, {
      headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' },
    })
  }
  return new Response(null, { status: 400 })
}

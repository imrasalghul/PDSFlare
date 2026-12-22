import { parseCid, SHA256_HASH_CODE, validateCidString } from '@atproto/lex-data'
import { ensureValidDid } from '@atproto/syntax'

export type BlobArea = 'blocks' | 'tmp' | 'quarantine'
export type BlobCommand =
  | { kind: 'stage'; name: string; bytes: Uint8Array }
  | { kind: 'complete'; name: string; uploadId: string; parts: R2UploadedPart[] }
  | { kind: 'copy'; from: BlobArea; name: string; cid: string }
  | { kind: 'cleanup'; from: BlobArea; name: string; version: string }
  | { kind: 'releaseTemp'; name: string }
  | { kind: 'collect'; cids: string[] }
  | { kind: 'delete'; names: string[] }
  | { kind: 'purge' }

// Preserve the upstream S3 layout, including literal percent escapes in did:web.
// The same CID in two accounts represents two independent objects.
export function blobPath(did: string, kind: BlobArea, name: string): string {
  ensureValidDid(did)
  if (kind === 'tmp') {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(name)) throw new Error('Invalid temporary blob key')
  } else if ((kind !== 'blocks' && kind !== 'quarantine') || !validateCidString(name)) {
    throw new Error('Invalid blob path')
  }
  return `${kind}/${did}/${name}`
}

// R2 may rate-limit consecutive writes to the same object. Only retry
// operations with a replayable payload or a freshly opened source stream.
export async function retryWrite<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation()
    } catch (err) {
      const status = err instanceof Error && 'status' in err ? err.status : undefined
      const throttled =
        status === 429 || (err instanceof Error && /\b429\b|Too Many Requests/i.test(err.message))
      if (!throttled || attempt >= 2) throw err
      await new Promise((resolve) => setTimeout(resolve, 1050 * (attempt + 1)))
    }
  }
}

// One queue per actor Durable Object. A version check is useful only if
// competing copies also use this queue, since R2 has no conditional DELETE.
// Stream copies directly inside the actor. They never hold up SQL reads.
export class BlobOperations {
  private tail: Promise<void> = Promise.resolve()
  private pending?: PromiseWithResolvers<void>
  private active = 0
  deleting?: Promise<void>

  get busy() {
    return this.pending?.promise
  }

  run(ctx: DurableObjectState, bucket: R2Bucket, did: string, op: BlobCommand, bump: () => void) {
    this.pending ??= Promise.withResolvers<void>()
    this.active++
    const attempt = async () => {
      const previous = this.tail
      const { promise, resolve } = Promise.withResolvers<void>()
      this.tail = promise
      await previous
      try {
        const sql = ctx.storage.sql
        switch (op.kind) {
          case 'stage':
            await bucket.put(blobPath(did, 'tmp', op.name), op.bytes)
            return
          case 'complete':
            await bucket
              .resumeMultipartUpload(blobPath(did, 'tmp', op.name), op.uploadId)
              .complete(op.parts)
            return
          case 'copy':
            return await copy(bucket, did, op, sql)
          case 'cleanup': {
            const source = blobPath(did, op.from, op.name)
            if ((await bucket.head(source))?.version !== op.version) return
            this.deleting = promise
            if (inUse(sql, op.from, op.name)) return
            await bucket.delete(source)
            return
          }
          case 'releaseTemp': {
            const key = blobPath(did, 'tmp', op.name)
            if (inUse(sql, 'tmp', op.name) || !(await bucket.head(key))) return
            this.deleting = promise
            if (!inUse(sql, 'tmp', op.name)) await bucket.delete(key)
            return
          }
          case 'collect': {
            this.deleting = promise
            const rows = sql
              .exec<{ cid: string }>(
                `SELECT value AS cid FROM json_each(?) candidate
                WHERE NOT EXISTS (SELECT 1 FROM blob WHERE cid=candidate.value)
                AND NOT EXISTS (SELECT 1 FROM record_blob WHERE blobCid=candidate.value)
                AND NOT EXISTS (SELECT 1 FROM space_record_blob WHERE blobCid=candidate.value)`,
                JSON.stringify(op.cids),
              )
              .toArray()
            if (rows.length) {
              // A transaction may have already copied a pending upload but
              // not yet published its metadata. It must retry from the
              // retained temp key if we collect its speculative copy.
              bump()
              await bucket.delete(rows.map(({ cid }) => blobPath(did, 'blocks', cid)))
            }
            return
          }
          case 'delete':
            this.deleting = promise
            await retryWrite(() =>
              bucket.delete(op.names.map((name) => blobPath(did, 'blocks', name))),
            )
            return
          case 'purge':
            this.deleting = promise
            await purge(bucket, did)
            return
        }
      } finally {
        this.deleting = undefined
        resolve()
      }
    }
    // Unconditional deletion holds the queue across retries. A conditional
    // operation may yield, but must re-read ownership and versions on retry.
    const result = (
      op.kind === 'delete' || op.kind === 'purge' ? attempt() : retryWrite(attempt)
    ).finally(() => {
      if (--this.active === 0) {
        this.pending!.resolve()
        this.pending = undefined
      }
    })
    // Finish a turn even if the caller disconnects, so the next operation
    // and actor deletion never wait on an abandoned queue promise.
    ctx.waitUntil(result.catch(() => {}))
    return result
  }
}

function inUse(sql: SqlStorage, area: BlobArea, name: string) {
  if (area === 'tmp')
    return sql.exec('SELECT 1 FROM blob WHERE tempKey=? LIMIT 1', name).toArray().length > 0
  const row = sql
    .exec<{ takedownRef: string | null }>('SELECT takedownRef FROM blob WHERE cid=?', name)
    .toArray()[0]
  return !!row && (area === 'blocks' ? row.takedownRef === null : row.takedownRef !== null)
}

async function copy(
  bucket: R2Bucket,
  did: string,
  op: Extract<BlobCommand, { kind: 'copy' }>,
  sql: SqlStorage,
) {
  const cid = parseCid(op.cid)
  if (op.from !== 'tmp' && op.name !== op.cid) throw new Error('Blob CID mismatch')
  const source = blobPath(did, op.from, op.name)
  const key = blobPath(did, op.from === 'blocks' ? 'quarantine' : 'blocks', op.cid)
  const file = await bucket.get(source)
  // Null is a missing blob. An earlier completed move is idempotent.
  if (!file) {
    if (op.from === 'tmp') {
      const owner = sql
        .exec<{ tempKey: string | null }>('SELECT tempKey FROM blob WHERE cid=?', op.cid)
        .toArray()[0]
      if (owner?.tempKey && owner.tempKey !== op.name) return { stale: true }
    }
    return (await bucket.head(key)) ? undefined : null
  }
  const digest = cid.multihash.digest
  const checksum = cid.multihash.code === SHA256_HASH_CODE ? { sha256: digest } : { sha512: digest }
  try {
    await bucket.put(key, file.body, { ...checksum, httpMetadata: file.httpMetadata })
  } catch (cause) {
    await file.body.cancel().catch(() => {})
    throw cause
  }
  return file.version
}

async function purge(bucket: R2Bucket, did: string) {
  ensureValidDid(did)
  for (const area of ['blocks', 'tmp', 'quarantine']) {
    const prefix = `${area}/${did}/`
    let cursor: string | undefined
    do {
      const page = await retryWrite(() => bucket.list({ prefix, cursor, limit: 1000 }))
      if (page.objects.length) {
        const keys = page.objects.map((entry) => entry.key)
        await retryWrite(() => bucket.delete(keys))
      }
      cursor = page.truncated ? page.cursor : undefined
    } while (cursor)
  }
}

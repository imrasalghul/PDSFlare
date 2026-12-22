import { createHash } from 'node:crypto'
import { type Cid, SHA512_HASH_CODE } from '@atproto/lex-data'
import { BlobNotFoundError, type BlobStore, type BlobStoreCreator } from '@atproto/repo'
import { ensureValidDid } from '@atproto/syntax'
import { AwsClient } from 'aws4fetch'
import PQueue from 'p-queue'
import { afterCommit } from '../driver'
import { runtime } from '../runtime'
import { type BlobArea, type BlobCommand, blobPath } from './blob-operations'
import { expectedActor } from './incarnation'
export { blobPath } from './blob-operations'

type BlobInput = Parameters<BlobStore['putTemp']>[0]
type DownloadConfig = {
  presignedDownloads?: boolean
  bucket: string
  endpoint?: string
  credentials?: { accessKeyId: string; secretAccessKey: string }
}

// A PDS upload arrives as an iterable without a known length. R2 requires
// known-length bodies, with uniform parts of at least 5 MiB except the last.
// Reuse one buffer and await every write before accepting more of the stream.
const PART_SIZE = 5 * 1024 * 1024

async function writeObject(
  bucket: R2Bucket,
  key: string,
  input: BlobInput,
  finish: (
    staged: { bytes: Uint8Array } | { uploadId: string; parts: R2UploadedPart[] },
  ) => Promise<void>,
  expected?: Cid,
) {
  const chunks = input instanceof Uint8Array ? [input] : input
  const hash = expected
    ? createHash(expected.multihash.code === SHA512_HASH_CODE ? 'sha512' : 'sha256')
    : undefined
  let upload: R2MultipartUpload | undefined
  const parts: R2UploadedPart[] = []
  let buffer = new Uint8Array(0)
  let used = 0
  try {
    for await (const chunk of chunks) {
      hash?.update(chunk)
      for (let offset = 0; offset < chunk.byteLength; ) {
        if (used === PART_SIZE) {
          upload ??= await bucket.createMultipartUpload(key)
          parts.push(await upload.uploadPart(parts.length + 1, buffer))
          used = 0
        }
        const count = Math.min(PART_SIZE - used, chunk.byteLength - offset)
        if (used + count > buffer.length) {
          // Avoid reserving an entire part for tiny images.
          const capacity = Math.min(PART_SIZE, Math.max(used + count, buffer.length * 2, 65536))
          const next = new Uint8Array(capacity)
          next.set(buffer.subarray(0, used))
          buffer = next
        }
        buffer.set(chunk.subarray(offset, offset + count), used)
        used += count
        offset += count
      }
    }

    if (hash && expected && !hash.digest().equals(expected.multihash.digest)) {
      throw new Error('Imported bytes do not match blob CID')
    }
    const tail = buffer.subarray(0, used)
    if (upload) {
      parts.push(await upload.uploadPart(parts.length + 1, tail))
      await finish({ uploadId: upload.uploadId, parts })
    } else {
      await finish({ bytes: tail })
    }
  } catch (cause) {
    // The upload might already have completed or expired. Keep the original
    // failure, including abort/timeout names used by the upstream route.
    await upload?.abort().catch(() => {})
    throw cause
  }
}

export class R2BlobStore implements BlobStore {
  // A copy holds a source and a destination connection simultaneously.
  // Bound parallel promotions even when a record references many blobs.
  private readonly moves = new PQueue({ concurrency: 2 })
  private readonly staged = new Set<string>()
  private readonly promotions = new Map<string, Promise<void>>()

  constructor(
    readonly did: string,
    private readonly bucket: R2Bucket = runtime().env.BLOBS,
    private readonly config?: DownloadConfig,
    private readonly actors: Env['DB'] = runtime().env.DB,
  ) {
    ensureValidDid(did)
  }

  static creator(options?: DownloadConfig | string, _tmp?: string): BlobStoreCreator {
    const config = typeof options === 'object' ? options : undefined
    return Object.assign((did: string) => new R2BlobStore(did, runtime().env.BLOBS, config), {
      async [Symbol.asyncDispose]() {},
    })
  }

  async [Symbol.asyncDispose]() {
    await this.moves.onIdle()
  }

  async putTemp(bytes: BlobInput): Promise<string> {
    const key = crypto.randomUUID()
    await this.stage(key, bytes)
    this.staged.add(key)
    return key
  }

  private operate(op: BlobCommand) {
    return this.actors.getByName('actor:' + this.did).blobOperation(op, expectedActor(this.did))
  }

  private async stage(name: string, bytes: BlobInput, expected?: Cid) {
    // Upload individual parts directly, but serialize the first moment the
    // object becomes visible with actor deletion. Even a very late upload
    // cannot materialize in a new account reusing this DID.
    await writeObject(
      this.bucket,
      blobPath(this.did, 'tmp', name),
      bytes,
      async (payload) => {
        if ('bytes' in payload) await this.operate({ kind: 'stage', name, bytes: payload.bytes })
        else await this.operate({ kind: 'complete', name, ...payload })
      },
      expected,
    )
  }

  // A duplicate upload of an already permanent blob or a rejected upload
  // never acquires a tempKey in the actor's DB. Do not retain its copy.
  async releaseUnclaimed() {
    for (const name of this.staged) {
      await this.operate({ kind: 'releaseTemp', name })
      this.staged.delete(name)
    }
  }

  async putPermanent(cid: Cid, bytes: BlobInput): Promise<void> {
    // Stage under a unique key so even direct permanent writes participate
    // in the actor's ordering without sending the upload through RPC.
    const key = crypto.randomUUID()
    await this.stage(key, bytes, cid)
    try {
      await this.makePermanent(key, cid)
    } catch (cause) {
      await this.operate({ kind: 'releaseTemp', name: key }).catch(() => {})
      throw cause
    }
  }

  async hasTemp(key: string): Promise<boolean> {
    return !!(await this.bucket.head(blobPath(this.did, 'tmp', key)))
  }

  async hasStored(cid: Cid): Promise<boolean> {
    return !!(await this.bucket.head(blobPath(this.did, 'blocks', cid.toString())))
  }

  async releaseReplacedTemp(key: string): Promise<void> {
    // A competing upload may have replaced this temp key without ever
    // committing. Clean up only after the replacement has committed.
    await afterCommit(async () => {
      await this.operate({ kind: 'releaseTemp', name: key })
    })
  }

  async makePermanent(key: string, cid: Cid): Promise<void> {
    // A single write may reference the same pending upload more than once.
    // Avoid simultaneous writes of identical bytes to the same R2 key.
    const source = blobPath(this.did, 'tmp', key)
    const id = source + '/' + cid
    const prior = this.promotions.get(id)
    if (prior) return prior
    const moving = this.move('tmp', key, cid)
    this.promotions.set(id, moving)
    try {
      await moving
    } finally {
      this.promotions.delete(id)
    }
  }

  async quarantine(cid: Cid): Promise<void> {
    await this.move('blocks', cid.toString(), cid)
  }

  async unquarantine(cid: Cid): Promise<void> {
    await this.move('quarantine', cid.toString(), cid)
  }

  private async move(from: BlobArea, name: string, cid: Cid): Promise<void> {
    await this.moves.add(async () => {
      const version = await this.operate({ kind: 'copy', from, name, cid: cid.toString() })
      if (version === null) throw new BlobNotFoundError()
      if (version === undefined) return
      if (typeof version === 'object') {
        // A concurrent re-upload committed a replacement temp key. Let
        // upstream retry the actor transaction and read the new metadata.
        throw Object.assign(new Error('Blob ownership changed'), { code: 'SQLITE_BUSY_SNAPSHOT' })
      }
      // Failed commits retain the old source. A later copy and the actual
      // version check + delete are ordered by the same actor object.
      await afterCommit(async () => {
        await this.operate({ kind: 'cleanup', from, name, version })
      })
    })
  }

  private async object(cid: Cid): Promise<R2ObjectBody> {
    const value = await this.bucket.get(blobPath(this.did, 'blocks', cid.toString()))
    if (!value) throw new BlobNotFoundError()
    return value
  }

  async getStream(cid: Cid): Promise<AsyncIterable<Uint8Array>> {
    return (await this.object(cid)).body
  }

  async getBytes(cid: Cid): Promise<Uint8Array> {
    return new Uint8Array(await (await this.object(cid)).arrayBuffer())
  }

  async getDownloadUrl(cid: Cid, mimeType: string): Promise<string | undefined> {
    if (!this.config?.presignedDownloads) return undefined
    const { endpoint, credentials, bucket } = this.config
    if (!credentials || !endpoint || !bucket) {
      throw new Error('Presigned downloads require the R2 S3 endpoint, bucket and credentials')
    }
    const url = new URL(endpoint)
    if (url.protocol !== 'https:' || !url.hostname.endsWith('.r2.cloudflarestorage.com')) {
      throw new Error('Expected an HTTPS R2 S3 endpoint')
    }
    if (!(await this.hasStored(cid))) throw new BlobNotFoundError()
    const key = blobPath(this.did, 'blocks', cid.toString())
    url.pathname = '/' + [bucket, ...key.split('/')].map(encodeURIComponent).join('/')
    url.search = new URLSearchParams({
      'X-Amz-Expires': '60',
      'response-content-type': /^[\x20-\x7e]+$/.test(mimeType)
        ? mimeType
        : 'application/octet-stream',
      'response-content-disposition': `attachment; filename="${cid}"`,
      'response-cache-control': 'private',
    }).toString()
    const client = new AwsClient({ service: 's3', region: 'auto', ...credentials })
    return (await client.sign(url, { method: 'GET', aws: { signQuery: true } })).url
  }

  async delete(cid: Cid): Promise<void> {
    await this.deleteMany([cid])
  }

  async deleteMany(cids: Cid[]): Promise<void> {
    const names = [...new Set(cids.map((cid) => cid.toString()))]
    for (let i = 0; i < names.length; i += 1000) {
      await this.operate({ kind: 'delete', names: names.slice(i, i + 1000) })
    }
  }

  async deleteUnreferenced(cids: Cid[]): Promise<void> {
    const names = [...new Set(cids.map((cid) => cid.toString()))]
    for (let i = 0; i < names.length; i += 1000) {
      await this.operate({ kind: 'collect', cids: names.slice(i, i + 1000) })
    }
  }

  async deleteAll(options?: { signal?: AbortSignal }): Promise<void> {
    options?.signal?.throwIfAborted()
    await this.operate({ kind: 'purge' })
  }
}

export { R2BlobStore as DiskBlobStore, R2BlobStore as S3BlobStore }

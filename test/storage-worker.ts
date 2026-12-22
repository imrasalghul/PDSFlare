// This entrypoint is bundled only by storage.test.mjs, never by the PDS.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { P256Keypair, Secp256k1Keypair } from '@atproto/crypto'
import { cidForRawBytes, cidForRawHash } from '@atproto/lex-data'
import { BlobNotFoundError, verifyRepoCar } from '@atproto/repo'
import { prepareCreate } from 'pds-upstream/repo/prepare.js'
import { BackgroundQueue } from '../src/background'
import { PdsDatabase as ProductionDatabase } from '../src/database'
import { withinTransaction } from '../src/driver'
import { withRuntime } from '../src/runtime'
import { R2BlobStore, blobPath } from '../src/storage/blobs'
import { importCar } from '../src/storage/car'
import { ImportStage, stmt } from '../src/storage/import-stage'
import {
  ActorStore,
  importActorSecrets,
  exportActorSecrets,
  exportReservations,
  importReservation,
} from '../src/storage/actor-store'
// Test-only actor binding. Hold a real R2 delete after the Worker has made
// its checks. Other SDK clients and SQL calls keep reaching the same actor.
type Fault = 'pauseDelete' | 'throttleDelete' | 'throttlePut'
class Faults {
  mode?: Fault
  pause?: PromiseWithResolvers<void>
  stats = { waiting: false, copies: 0, puts: 0, deletes: 0, queries: 0 }
  bucket(bucket: R2Bucket) {
    return new Proxy(bucket, {
      get: (target, prop) => {
        if (prop === 'put' || prop === 'delete')
          return async (...args: unknown[]) => {
            if (prop === 'put') this.stats.puts++
            else this.stats.deletes++
            if (
              (this.mode === 'throttlePut' && prop === 'put') ||
              (this.mode === 'throttleDelete' && prop === 'delete')
            ) {
              this.mode = undefined
              throw Object.assign(new Error('Too Many Requests'), { status: 429 })
            }
            if (this.mode === 'pauseDelete' && prop === 'delete') {
              this.mode = undefined
              this.pause = Promise.withResolvers<void>()
              this.stats.waiting = true
              await this.pause.promise
              this.stats.waiting = false
            }
            return Reflect.apply(target[prop], target, args)
          }
        return Reflect.get(target, prop).bind(target)
      },
    })
  }
}

export class PdsDatabase extends ProductionDatabase {
  private failures: Faults
  constructor(ctx: DurableObjectState, env: Env) {
    const faults = new Faults()
    super(ctx, Object.assign(Object.create(env), { BLOBS: faults.bucket(env.BLOBS) }))
    this.failures = faults
  }
  fault(action?: Fault | 'resume') {
    if (action === 'resume') this.failures.pause?.resolve()
    else if (action) {
      this.failures.mode = action
      this.failures.stats = { waiting: false, copies: 0, puts: 0, deletes: 0, queries: 0 }
    }
    return this.failures.stats
  }
  override blobOperation(...args: Parameters<ProductionDatabase['blobOperation']>) {
    if (args[0].kind === 'copy') this.failures.stats.copies++
    return super.blobOperation(...args)
  }
  override query(...args: Parameters<ProductionDatabase['query']>) {
    this.failures.stats.queries++
    return super.query(...args)
  }
}

const controller = (env: Env, did: string) =>
  env.DB.getByName('actor:' + did) as unknown as DurableObjectStub<PdsDatabase>

async function until(db: DurableObjectStub<PdsDatabase>, check: (s: Faults['stats']) => boolean) {
  for (let n = 0; n < 100; n++) {
    const state = await db.fault()
    if (check(state)) return state
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('Timed out waiting for R2 interleaving')
}

const sample = new TextEncoder().encode('PDSFlare')
const did = 'did:example:alice'
const other = 'did:web:example.com%3A443'

async function blobs(env: Env) {
  const store = new R2BlobStore(did)
  const second = new R2BlobStore(other, env.BLOBS, {
    endpoint: 'https://example.r2.cloudflarestorage.com',
    bucket: 'test',
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    presignedDownloads: true,
  })
  const cid = await cidForRawBytes(sample)
  assert.throws(() => blobPath(did, 'tmp', '../escape'))
  assert.throws(() => blobPath(did + '/sub', 'blocks', cid.toString()))
  const key = await store.putTemp([sample.slice(0, 2), sample.slice(2)])
  assert(await store.hasTemp(key))
  assert(!(await second.hasTemp(key)))
  assert(!(await store.hasStored(cid)))
  await assert.rejects(second.makePermanent(key, cid), BlobNotFoundError)
  await assert.rejects(
    withinTransaction('actor:' + did, async () => {
      await store.makePermanent(key, cid)
      throw new Error('rollback')
    }),
    /rollback/,
  )
  assert(await store.hasTemp(key))
  await Promise.all(Array.from({ length: 4 }, () => store.makePermanent(key, cid)))
  assert(!(await store.hasTemp(key)))
  await store.makePermanent(key, cid)
  assert.deepEqual(await store.getBytes(cid), sample)
  assert.equal(await store.getDownloadUrl(cid, 'text/plain'), undefined)
  await second.putPermanent(cid, sample)
  const signed = new URL((await second.getDownloadUrl(cid, 'text/plain'))!)
  assert.equal(decodeURIComponent(signed.pathname), '/test/blocks/' + other + '/' + cid)
  assert.equal(signed.searchParams.get('X-Amz-Expires'), '60')
  assert(signed.searchParams.get('X-Amz-Signature'))
  await store.quarantine(cid)
  await assert.rejects(store.getStream(cid), BlobNotFoundError)
  assert(await second.hasStored(cid))
  const db = controller(env, did)
  await db.fault('throttlePut')
  await new R2BlobStore(did).unquarantine(cid)
  assert.equal((await db.fault()).puts, 2)
  assert.deepEqual(await store.getBytes(cid), sample)
  await store.putTemp(new Uint8Array())
  await store.quarantine(cid)
  await store.deleteAll()
  assert.equal((await env.BLOBS.list({ prefix: 'quarantine/' + did + '/' })).objects.length, 0)
  assert.equal((await env.BLOBS.list({ prefix: 'tmp/' + did + '/' })).objects.length, 0)
  assert(await second.hasStored(cid))
  await second.deleteMany([cid, cid])
  assert(!(await second.hasStored(cid)))
}

async function races(env: Env) {
  const did = 'did:example:blob-race'
  const db = controller(env, did)
  const first = new R2BlobStore(did)
  const second = new R2BlobStore(did)
  const data = new TextEncoder().encode('restored blob')
  const cid = await cidForRawBytes(data)
  await first.putPermanent(cid, data)

  // Both moves reach the actor, but the second copy must not replace the
  // first one's source until the outstanding unconditional delete ends.
  await db.fault('pauseDelete')
  const quarantine = first.quarantine(cid)
  await until(db, (state) => state.waiting)
  const restore = second.unquarantine(cid)
  try {
    const state = await until(db, (state) => state.copies === 2)
    assert.equal(state.puts, 1)
  } finally {
    await db.fault('resume')
  }
  await Promise.all([quarantine, restore])
  assert.deepEqual(await second.getBytes(cid), data)

  const store = actors()
  const key = await Secp256k1Keypair.create({ exportable: true })
  await store.create(did, key, await P256Keypair.create({ exportable: true }))
  await store.transact(did, (tx) => tx.repo.createRepo([]))
  // A new metadata transaction arriving after the last reference check
  // waits for deletion, then promotes the new upload safely.
  await store.writeNoTransaction(did, async (writer) => {
    const metadata = await writer.repo.blob.uploadBlobAndGetMetadata(Readable.from([data]))
    await db.fault('pauseDelete')
    const cleanup = first.deleteUnreferenced([cid])
    await until(db, (state) => state.waiting)
    let tracked = false
    const upload = writer.transact(async (tx) => {
      const ref = await tx.repo.blob.trackUntetheredBlob(metadata)
      tracked = true
      await tx.repo.blob.verifyBlobAndMakePermanent(ref)
    })
    try {
      await until(db, (state) => state.queries > 0)
      assert.equal(tracked, false)
    } finally {
      await db.fault('resume')
    }
    await Promise.all([cleanup, upload])
  })
  assert.deepEqual(await second.getBytes(cid), data)

  // The other possible order is an R2 promotion before SQL commit.
  // A stale cleanup must invalidate this optimistic attempt. The retry
  // reads current ownership and reuses the still-available pending key.
  const attempts = await store.writeNoTransaction(did, async (writer) => {
    const metadata = await writer.repo.blob.uploadBlobAndGetMetadata(Readable.from([sample]))
    let attempts = 0
    await writer.transact(async (tx) => {
      const ref = await tx.repo.blob.trackUntetheredBlob(metadata)
      await tx.repo.blob.verifyBlobAndMakePermanent(ref)
      if (++attempts === 1) await first.deleteUnreferenced([metadata.cid])
    })
    return attempts
  })
  assert.equal(attempts, 2)
  assert.deepEqual(await second.getBytes(await cidForRawBytes(sample)), sample)

  // R2 throttling must release the guard and retry the ownership check.
  const reclaimed = new TextEncoder().encode('reclaimed')
  const retryCid = await cidForRawBytes(reclaimed)
  await first.putPermanent(retryCid, reclaimed)
  await db.fault('throttleDelete')
  const retry = first.deleteUnreferenced([retryCid])
  await until(db, (state) => state.deletes === 1)
  await store.writeNoTransaction(did, async (writer) => {
    const metadata = await writer.repo.blob.uploadBlobAndGetMetadata(Readable.from([reclaimed]))
    await writer.transact(async (tx) => {
      const ref = await tx.repo.blob.trackUntetheredBlob(metadata)
      await tx.repo.blob.verifyBlobAndMakePermanent(ref)
    })
  })
  await retry
  assert.deepEqual(await second.getBytes(retryCid), reclaimed)

  // A second owner may replace and clean up our pending upload while
  // the first copy waits for R2. Retry the SQL transaction with its key.
  const pending = new TextEncoder().encode('new temporary key')
  const upload = () =>
    store.writeNoTransaction(did, async (writer) => {
      const metadata = await writer.repo.blob.uploadBlobAndGetMetadata(Readable.from([pending]))
      const ref = await writer.transact((tx) => tx.repo.blob.trackUntetheredBlob(metadata))
      return { key: metadata.tempKey, ref }
    })
  const prior = await upload()
  await db.fault('throttlePut')
  let promotions = 0
  const promotion = store.transact(did, async (tx) => {
    promotions++
    await tx.repo.blob.verifyBlobAndMakePermanent(prior.ref)
  })
  await until(db, (state) => state.puts === 1)
  const current = await upload()
  assert.notEqual(current.key, prior.key)
  await until(db, (state) => state.deletes >= 1)
  await promotion
  assert.equal(promotions, 2)
  assert(!(await first.hasTemp(prior.key)))
  assert.deepEqual(await second.getBytes(prior.ref.ref), pending)

  // Explicit deletes have no reference test. They must hold ordering
  // across retries, or a delayed deletion erases the new permanent copy.
  const replacement = await second.putTemp(data)
  await db.fault('throttleDelete')
  const deletion = first.delete(cid)
  await until(db, (state) => state.deletes === 1)
  const replace = second.makePermanent(replacement, cid)
  assert.equal((await until(db, (state) => state.copies === 1)).puts, 0)
  await Promise.all([deletion, replace])
  assert.deepEqual(await first.getBytes(cid), data)

  // A backup taken mid-purge would still see the actor rows. Refuse it
  // until all three prefixes and the actor metadata have been removed.
  await db.fault('pauseDelete')
  const destroying = store.destroy(did)
  await until(db, (state) => state.waiting)
  try {
    await assert.rejects(controller(env, did).backupInfo(), /Drain blob operations/)
  } finally {
    await db.fault('resume')
  }
  await destroying
  assert(!(await first.hasStored(cid)))
  assert(!(await store.exists(did)))
}

async function multipart(env: Env) {
  const store = new R2BlobStore(did)
  const part = new Uint8Array(1024 * 1024 + 7)
  const hash = createHash('sha256')
  async function* chunks() {
    // Exercise a migration above a free zone's single-request limit. The
    // object is generated in place so the test also catches whole-body reads.
    for (let i = 0; i < 105; ++i) {
      part.fill(i)
      hash.update(part)
      yield part
    }
  }
  const key = await store.putTemp(chunks())
  const cid = cidForRawHash(hash.digest())
  await store.makePermanent(key, cid)
  const actual = createHash('sha256')
  for await (const bytes of await store.getStream(cid)) actual.update(bytes)
  assert(cid.equals(cidForRawHash(actual.digest())))
  await store.delete(cid)
  await assert.rejects(store.putPermanent(cid, sample), /do not match/)
  await assert.rejects(
    store.putTemp(
      (async function* () {
        yield new Uint8Array(6 * 1024 * 1024)
        throw new Error('incomplete')
      })(),
    ),
    /incomplete/,
  )
  assert.equal((await env.BLOBS.list({ prefix: 'tmp/' + did + '/' })).objects.length, 0)
}

function actors() {
  return new ActorStore(
    { directory: '', cacheSize: 0, disableWalAutoCheckpoint: false, synchronousFull: false },
    { blobstore: R2BlobStore.creator(), backgroundQueue: new BackgroundQueue(undefined) },
  )
}

async function secrets(env: Env) {
  const store = actors()
  const pair = await Secp256k1Keypair.create({ exportable: true })
  const signing = await pair.export()
  const original = { signing, plc: sample }
  await importActorSecrets(did, original)
  await importActorSecrets(did, original)
  assert.equal((await store.keypair(did)).did(), pair.did())
  assert.equal(await store.kemKeypair(did), undefined)
  const keys = await Promise.all(Array.from({ length: 6 }, () => store.ensureKemKeypair(did)))
  assert.equal(new Set(keys.map((k) => k.did())).size, 1)
  const backup = await exportActorSecrets(did)
  assert.deepEqual(backup.signing, signing)
  assert.deepEqual(backup.plc, sample)
  assert.equal((await P256Keypair.import(backup.kem!)).did(), keys[0].did())
  assert.deepEqual(await keys[0].export(), backup.kem)
  assert.deepEqual(await (await store.kemKeypair(did))!.export(), backup.kem)
  await importActorSecrets(did, backup)
  await assert.rejects(
    importActorSecrets(did, { ...backup, plc: new Uint8Array([1]) }),
    /overwrite/,
  )
  const db = env.DB.getByName('actor:' + did)
  const raw = await db.query([{ sql: 'SELECT signing,kem,plc FROM pdsflare_actor', args: [] }])
  if ('error' in raw) throw new Error(raw.error)
  assert.equal((raw.rows[0].signing as ArrayBuffer).byteLength, signing.length + 29)
  // Even a valid envelope for the same DID fails under another column.
  await db.query([{ sql: 'UPDATE pdsflare_actor SET plc = signing', args: [] }])
  await assert.rejects(store.getPlcOp(did))
  await store.storePlcOp(did, sample)
  assert.deepEqual(await store.getPlcOp(did), sample)
  await store.clearPlcOp(did)
  await assert.rejects(store.getPlcOp(did), { code: 'ENOENT' })
  await store.destroy(did)
  assert(!(await store.exists(did)))
  await assert.rejects(store.ensureKemKeypair(did))
  await assert.rejects(store.openDb(did))
}

async function reservations() {
  const store = actors()
  const keys = await Promise.all(Array.from({ length: 5 }, () => store.reserveKemKeypair(other)))
  assert.equal(new Set(keys).size, 1)
  const signingKey = await store.reserveSigningKeypair()
  const kemKey = keys[0]
  assert.equal((await store.getReservedSigningKeypair(signingKey))?.did(), signingKey)
  assert.equal((await store.getReservedKemKeypair(other))?.did(), kemKey)
  const backup = []
  for await (const row of exportReservations()) backup.push(row)
  assert.equal(backup.length, 2)
  const remaining = []
  for await (const row of exportReservations(backup[0].kind, backup[0].name)) remaining.push(row)
  assert.deepEqual(remaining, backup.slice(1))
  await assert.rejects(store.clearReservedKeys('../x', { signingKey, kemKey }))
  await store.clearReservedKeys(other, { signingKey, kemKey })
  assert.equal(await store.getReservedKemKeypair(other), undefined)
  for (const row of backup) await importReservation(row.kind, row.name, row.bytes)
  assert.equal((await store.getReservedSigningKeypair(signingKey))?.did(), signingKey)
  await store.clearReservedKeys(other, { signingKey, kemKey })
}

async function repo(env: Env) {
  const store = actors()
  const signing = await Secp256k1Keypair.create({ exportable: true })
  const kem = await P256Keypair.create({ exportable: true })
  await store.create(did, signing, kem)
  await assert.rejects(store.create(did, signing, kem), /already exists/)
  const initial = await store.transact(did, (tx) => tx.repo.createRepo([]))
  const upload = () =>
    store.writeNoTransaction(did, async (writer) => {
      const meta = await writer.repo.blob.uploadBlobAndGetMetadata(Readable.from([sample]))
      return writer.transact((tx) => tx.repo.blob.trackUntetheredBlob(meta))
    })
  const image = await upload()
  await upload()
  const write = await prepareCreate({
    did,
    collection: 'example.test.photo',
    rkey: '1',
    record: { image },
  })
  const commit = await store.transact(did, (tx) => tx.repo.processWrites([write], initial.cid))
  assert.equal(commit.since, initial.rev)
  await assert.rejects(store.transact(did, (tx) => tx.repo.processWrites([write], initial.cid)))
  const concurrent = await Promise.all(
    ['2', '3'].map((rkey) =>
      prepareCreate({
        did,
        collection: 'example.test.photo',
        rkey,
        record: { image },
      }),
    ),
  )
  const race = await Promise.allSettled(
    concurrent.map((change) =>
      store.transact(did, (tx) => tx.repo.processWrites([change], commit.cid)),
    ),
  )
  assert.equal(race.filter((result) => result.status === 'fulfilled').length, 1)
  const lost = race.find((result) => result.status === 'rejected')
  assert.equal(lost?.reason?.constructor.name, 'BadCommitSwapError')
  await upload()
  const bucket = new R2BlobStore(did)
  await bucket.deleteUnreferenced([image.ref])
  assert(await bucket.hasStored(image.ref))
  await store.read(did, async (reader) => {
    const record = await reader.record.getRecord(write.uri, null)
    assert.equal(record?.cid, write.cid.toString())
    assert(await reader.repo.blob.hasRecordsForBlob(image.ref))
    const car = await reader.repo.storage.getCarStream()
    const data = []
    for await (const chunk of car) data.push(chunk)
    const verified = await verifyRepoCar(Buffer.concat(data), did, signing.did())
    assert.equal(verified.creates.length, 2)
  })
  assert.equal((await env.BLOBS.list({ prefix: 'tmp/' + did + '/' })).objects.length, 0)
  await store.destroy(did)
}

async function staging(env: Env) {
  const store = actors()
  const signing = await Secp256k1Keypair.create({ exportable: true })
  const kem = await P256Keypair.create({ exportable: true })
  await store.create(did, signing, kem)
  const initial = await store.transact(did, (tx) => tx.repo.createRepo([]))
  // Model a disconnected run whose finally block never executes.
  const stale = await ImportStage.start(did)
  await stale.add('block', initial.cid.toString(), sample)
  await stale.flush(stmt('UPDATE pdsflare_import SET expires=0 WHERE run=?', stale.id))
  const competing = await prepareCreate({
    did,
    collection: 'example.test.photo',
    rkey: 'race',
    record: { text: 'preserve me' },
  })
  const stream = (async function* () {
    await store.transact(did, (tx) => tx.repo.processWrites([competing], initial.cid))
    yield* initial.newBlocks
  })()
  await assert.rejects(importCar(did, initial.cid, stream), /changed during import/)
  await store.read(did, async (reader) => {
    assert.equal(
      (await reader.record.getRecord(competing.uri, null))?.cid,
      competing.cid.toString(),
    )
  })
  const db = env.DB.getByName('actor:' + did)
  for (const table of [
    'import',
    'block',
    'record',
    'node',
    'link',
    'backlink',
    'unlinked',
    'writer',
    'member',
    'publication',
  ]) {
    const result = await db.query([stmt('SELECT count(*) AS n FROM pdsflare_' + table)])
    if ('error' in result) throw new Error(result.error)
    assert.equal(result.rows[0].n, 0, table)
  }
  await store.destroy(did)
}

const cases = { blobs, races, multipart, secrets, reservations, repo, staging }
export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return withRuntime(env, ctx, async () => {
      try {
        const name = new URL(request.url).pathname.slice(1) as keyof typeof cases
        await cases[name](env)
        return new Response('ok')
      } catch (err) {
        return new Response((err as Error).stack, { status: 500 })
      }
    })
  },
}

import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { backup } from '../scripts/migration/backup.mjs'
import { connect } from '../scripts/migration/client.mjs'
import { restore } from '../scripts/migration/import.mjs'
import { snapshot } from '../scripts/migration/source.mjs'
import { ok, plcFixture, rpc, signup } from './client.mjs'
import { native } from './native.mjs'
import { testBindings, worker } from './worker.mjs'

test('pending uploads remain private and can be attached after native and Worker migration', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pds-pending-'))
  const source = join(dir, 'source')
  const restored = join(dir, 'restored')
  await mkdir(source)
  const bindings = testBindings()
  const maintenance = { ...bindings, PDS_MAINTENANCE_SECRET: randomBytes(32).toString('hex') }
  const plc = plcFixture()
  let pds = await native(source, bindings, plc)
  t.after(async () => {
    await pds.dispose()
    await rm(dir, { recursive: true, force: true })
  })
  const { did, accessJwt: token } = await signup(pds, bindings)
  const change = async (mode) => {
    await pds.dispose()
    pds = worker(mode ? { ...maintenance, PDS_MAINTENANCE_MODE: mode } : bindings, {
      outboundService: plc.outboundService,
      resourcePersistencePath: join(dir, 'worker'),
    })
    if (mode)
      return connect('http://localhost:8787', maintenance, mode, pds.dispatchFetch.bind(pds))
  }
  const upload = async (payload) =>
    (await ok(rpc(pds, 'com.atproto.repo.uploadBlob', { token, body: payload }))).blob
  const attach = async (blob, payload, rkey) => {
    const get = () => rpc(pds, 'com.atproto.sync.getBlob', { params: { did, cid: blob.ref.$link } })
    const pending = await get()
    assert.equal(pending.status, 400)
    assert.equal((await pending.json()).error, 'BlobNotFound')
    const collection = 'com.example.pending'
    await ok(
      rpc(pds, 'com.atproto.repo.createRecord', {
        token,
        body: {
          repo: did,
          collection,
          rkey,
          validate: false,
          record: { $type: collection, file: blob },
        },
      }),
    )
    const response = await get()
    assert.equal(response.status, 200)
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), payload)
  }

  // One more byte than a maintenance upload part exercises R2 multipart.
  const first = randomBytes(6 * 1024 * 1024 + 1)
  const fromDisk = await upload(first)
  const send = await change('import')
  const pendingFile = await snapshot(source, (s) => s.blobs[0].file)
  const damaged = Buffer.from(first)
  damaged[0] ^= 1
  await writeFile(pendingFile, damaged)
  await assert.rejects(
    snapshot(source, () => {}),
    /does not match its CID/,
  )
  await writeFile(pendingFile, first)
  const key = await snapshot(source, async (s) => {
    assert.equal(s.blobs.length, 1)
    assert.equal(s.blobs[0].area, 'tmp')
    await restore(s, send)
    return s.blobs[0].name
  })
  await change()
  const bucket = await pds.getR2Bucket('BLOBS')
  const prefix = 'tmp/' + did + '/'
  assert.equal((await bucket.head(prefix + key)).size, first.length)
  await attach(fromDisk, first, 'from-disk')
  const second = randomBytes(65537)
  const fromWorker = await upload(second)
  const pending = (await bucket.list({ prefix })).objects
  assert.equal(pending.length, 1)
  assert.equal(pending[0].size, second.length)
  const diskKey = pending[0].key.slice(prefix.length)

  const read = await change('backup')
  const saved = await backup(restored, read)
  assert.equal(saved.blobs, 2)
  assert.equal(saved.blobBytes, first.length + second.length)
  assert.deepEqual(await readFile(join(restored, 'blocks', 'tempt', did, diskKey)), second)
  await pds.dispose()
  pds = await native(restored, bindings, plc)
  await attach(fromWorker, second, 'from-worker')
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp, mkdir, rm, readFile, symlink, readdir } from 'node:fs/promises'
import { PDS as LegacyPDS } from '@atproto/pds-legacy'
import SQLite from 'better-sqlite3'
import { native } from './native.mjs'
import { worker, testBindings } from './worker.mjs'
import { plcFixture, signup, ok, rpc } from './client.mjs'
import {
  MemoryBlockstore,
  Repo,
  WriteOpAction,
  blocksToCarFile,
  verifyRepoCar,
} from '@atproto/repo'
import { snapshot, actorPath, batches } from '../scripts/migration/source.mjs'
import { backup } from '../scripts/migration/backup.mjs'
import { restore, summary } from '../scripts/migration/import.mjs'
import { connect } from '../scripts/migration/client.mjs'

test('offline native → Worker → native with the same identity, credentials, repo, blobs and private Spaces', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pdsflare-roundtrip-'))
  const original = join(dir, 'source'),
    restored = join(dir, 'restored')
  await mkdir(original)
  const b = testBindings({ PDS_REQUIRE_RESTORE: 'true' }),
    plc = plcFixture()
  const maintenance = { ...b, PDS_MAINTENANCE_SECRET: randomBytes(32).toString('hex') }
  const base = 'http://localhost:8787'
  let current = await native(original, b, plc)
  t.after(async () => {
    await current?.dispose()
    await rm(dir, { recursive: true, force: true })
  })
  const change = async (mode) => {
    await current.dispose()
    current = worker(mode ? { ...maintenance, PDS_MAINTENANCE_MODE: mode } : b, {
      outboundService: plc.outboundService,
      resourcePersistencePath: join(dir, 'workerd'),
    })
    await current.ready
    if (mode) {
      const blocked = await current.dispatchFetch(base + '/xrpc/_health')
      assert.equal(blocked.status, 503)
      await blocked.text()
      const dispatch = current.dispatchFetch.bind(current)
      await assert.rejects(
        connect(
          base,
          { ...maintenance, PDS_MAINTENANCE_SECRET: randomBytes(32).toString('hex') },
          mode,
          dispatch,
        ),
        /503/,
      )
      await assert.rejects(
        connect(base, { ...maintenance, PDS_JWT_SECRET: 'invalid' }, mode, dispatch),
        /differ/,
      )
      return connect(base, maintenance, mode, dispatch)
    }
    const hidden = await current.dispatchFetch(base + '/_pdsflare/migration')
    assert.equal(hidden.status, 404)
  }
  const { did, accessJwt: token, handle } = await signup(current, b)
  const appPassword = await ok(
    rpc(current, 'com.atproto.server.createAppPassword', { token, body: { name: 'backup-test' } }),
  )
  await ok(rpc(current, 'com.atproto.server.reserveSigningKey', { body: {} }))
  await ok(rpc(current, 'com.atproto.server.reserveKemKey', { body: {} }))
  const payload = randomBytes(6 * 1024 * 1024 + 53)
  const { blob } = await ok(rpc(current, 'com.atproto.repo.uploadBlob', { token, body: payload }))
  const { space } = await ok(
    rpc(current, 'com.atproto.space.createSpace', {
      token,
      body: { spaceType: 'com.example.group', policy: { $type: 'com.atproto.memberspace.policy' } },
    }),
  )
  const collection = 'com.example.photo'
  const body = {
    repo: did,
    collection,
    rkey: 'original',
    validate: false,
    record: { $type: collection, image: blob },
  }
  await ok(rpc(current, 'com.atproto.space.createRecord', { token, body: { ...body, space } }))
  const first = await ok(rpc(current, 'com.atproto.repo.createRecord', { token, body }))
  const verify = async (expected) => {
    assert.equal((await ok(rpc(current, 'com.atproto.server.getSession', { token }))).did, did)
    for (const password of ['secret-for-ephemeral-tests', appPassword.password]) {
      const loggedIn = await ok(
        rpc(current, 'com.atproto.server.createSession', {
          body: { identifier: handle, password },
        }),
      )
      assert.equal(loggedIn.did, did)
    }
    const params = { repo: did, collection, rkey: body.rkey }
    assert.equal((await ok(rpc(current, 'com.atproto.repo.getRecord', { params }))).cid, first.cid)
    const privateRecord = await ok(
      rpc(current, 'com.atproto.space.getRecord', { token, params: { ...params, space } }),
    )
    assert.equal(privateRecord.value.image.ref.$link, blob.ref.$link)
    const resp = await rpc(current, 'com.atproto.sync.getBlob', {
      params: { did, cid: blob.ref.$link },
    })
    assert.equal(resp.status, 200)
    assert.deepEqual(Buffer.from(await resp.arrayBuffer()), payload)
    const car = await rpc(current, 'com.atproto.sync.getRepo', { params: { did } })
    const verified = await verifyRepoCar(
      new Uint8Array(await car.arrayBuffer()),
      did,
      plc.docs.get(did).verificationMethods.atproto,
    )
    assert.equal(verified.creates.length, expected)
  }
  let send = await change('import')
  const before = await snapshot(original, summary)
  assert.equal(before.reservations, 2)
  assert.equal(before.blobBytes, payload.length)
  const moved = await snapshot(original, async (s) => {
    // Drop a transfer after a successful delivery, then retry the same snapshot.
    await assert.rejects(
      restore(s, async (op, args) => {
        const value = await send(op, args)
        if (op === 'write') throw new Error('interrupted')
        return value
      }),
      /interrupted/,
    )
    // A serving deployment must not expose a partially restored PDS.
    await change()
    const partial = await current.dispatchFetch(base + '/xrpc/_health')
    assert.equal(partial.status, 503)
    await partial.text()
    send = await change('import')
    for (const role of ['actor', 'directory']) {
      await assert.rejects(
        restore(s, async (op, args) => {
          const value = await send(op, args)
          if (op === 'finish' && args.db === role) throw new Error('lost acknowledgement')
          return value
        }),
        /lost acknowledgement/,
      )
    }
    return restore(s, send)
  })
  assert.deepEqual(moved, before)
  const saved = b.PDS_KEY_ENCRYPTION_SECRET
  b.PDS_KEY_ENCRYPTION_SECRET = randomBytes(32).toString('hex')
  await change()
  const wrongKey = await current.dispatchFetch(base + '/xrpc/_health')
  assert.equal(wrongKey.status, 503)
  await wrongKey.text()
  b.PDS_KEY_ENCRYPTION_SECRET = saved
  await change()
  await verify(1)
  const second = await ok(
    rpc(current, 'com.atproto.repo.createRecord', {
      token,
      body: { ...body, rkey: 'on-worker', swapCommit: first.commit.cid },
    }),
  )
  assert.notEqual(second.commit.cid, first.commit.cid)
  await verify(2)
  const get = await change('backup')
  const copied = await backup(restored, get)
  assert.equal(copied.actors, before.actors)
  assert.equal(copied.reservations, 2)
  assert.equal(copied.blobBytes, payload.length)
  for (const key of ['key', 'kem_key'])
    assert.deepEqual(
      await readFile(join(actorPath(original, did), key)),
      await readFile(join(actorPath(restored, did), key)),
    )
  const locked = await change('import')
  await assert.rejects(locked('start', { id: 'a'.repeat(64) }), /409/)
  await current.dispose()
  current = await native(restored, b, plc)
  await verify(2)
  await ok(
    rpc(current, 'com.atproto.repo.createRecord', {
      token,
      body: { ...body, rkey: 'back-on-disk', swapCommit: second.commit.cid },
    }),
  )
  await verify(3)
})

test('native 0.7.1 signed snapshot with a large first row restores through workerd and rolls back to 0.7.1', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pdsflare-legacy-'))
  const original = join(root, 'source')
  const restored = join(root, 'restored')
  const plc = plcFixture()
  const b = testBindings({ PDS_MAINTENANCE_SECRET: randomBytes(32).toString('hex') })
  await mkdir(original)
  let current
  t.after(async () => {
    await current?.dispose()
    await rm(root, { recursive: true, force: true })
  })
  current = await native(original, b, plc, {}, LegacyPDS)
  const { did, accessJwt: token } = await signup(current, b)
  const collection = 'com.example.large'
  const rkey = 'first'
  const value = { $type: collection, text: 'a'.repeat(2 * 1024 * 1024 + 511) }
  const signer = await current.pds.ctx.actorStore.keypair(did)
  const commit = await Repo.formatInitCommit(new MemoryBlockstore(), did, signer, [
    { action: WriteOpAction.Create, collection, rkey, record: value },
  ])
  await ok(
    rpc(current, 'com.atproto.repo.importRepo', {
      token,
      body: await blocksToCarFile(commit.cid, commit.newBlocks),
      headers: { 'content-type': 'application/vnd.ipld.car' },
    }),
  )
  await current.dispose()
  current = undefined
  // Row order is independent of the signed DAG. Make the large, valid
  // record the first row, followed by a small MST block and commit.
  const db = new SQLite(join(actorPath(original, did), 'store.sqlite'))
  try {
    db.prepare('UPDATE repo_block SET rowid=0 WHERE size>?').run(2 * 1024 * 1024)
    const pages = [...batches(db, 'actor')].filter((p) => p.table === 'repo_block')
    assert.deepEqual(
      pages.map((p) => p.rows.length),
      [1, 2],
    )
    assert(pages[0].rows[0].at(-1).length > 2 * 1024 * 1024)
  } finally {
    db.close()
  }
  async function start(mode) {
    await current?.dispose()
    current = worker(mode ? { ...b, PDS_MAINTENANCE_MODE: mode } : b, {
      resourcePersistencePath: join(root, 'workerd'),
      outboundService: plc.outboundService,
    })
    await current.ready
    if (mode) return connect('http://localhost:8787', b, mode, current.dispatchFetch.bind(current))
  }
  const verify = async () => {
    assert.equal((await ok(rpc(current, 'com.atproto.server.getSession', { token }))).did, did)
    const record = await ok(
      rpc(current, 'com.atproto.repo.getRecord', {
        params: { repo: did, collection, rkey },
      }),
    )
    assert.deepEqual(record.value, value)
  }
  const send = await start('import')
  await snapshot(original, (source) => restore(source, send))
  await start()
  await verify()
  const body = { repo: did, collection, rkey: 'new', record: { $type: collection, text: 'second' } }
  const onWorker = await ok(rpc(current, 'com.atproto.repo.createRecord', { token, body }))
  await backup(restored, await start('backup'))
  await current.dispose()
  current = await native(restored, b, plc, {}, LegacyPDS)
  await verify()
  await ok(
    rpc(current, 'com.atproto.repo.createRecord', {
      token,
      body: { ...body, rkey: 'rollback', swapCommit: onWorker.commit.cid },
    }),
  )
})

test('native 0.7.3 snapshots accept drained actor deletion directories and refuse hidden stores and outstanding claims', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pdsflare-deletion-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const b = testBindings()
  const service = await native(root, b, plcFixture())
  try {
    const { did } = await signup(service, b)
    await ok(
      rpc(service, 'com.atproto.admin.deleteAccount', {
        admin: b.PDS_ADMIN_PASSWORD,
        body: { did },
      }),
    )
    await service.pds.ctx.accountDeleter.processAll()
  } finally {
    await service.dispose()
  }
  const before = await snapshot(root, (s) => s.id)
  for (const name of ['deleted', 'removing']) {
    const dir = join(root, 'actors', name)
    assert.deepEqual(await readdir(dir), [])
    const pending = join(dir, 'did:example:incomplete')
    await mkdir(pending)
    await assert.rejects(snapshot(root, summary), /pending account deletion/i)
    assert.deepEqual(await readdir(dir), ['did:example:incomplete'])
    await rm(pending, { recursive: true })
    await rm(dir, { recursive: true })
    assert.equal(await snapshot(root, (s) => s.id), before)
    await symlink(root, dir)
    await assert.rejects(snapshot(root, summary), /real snapshot directory/)
    await rm(dir)
  }
})

test('a late account deletion keeps an in-progress Worker backup marked incomplete', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pdsflare-unfinished-backup-'))
  const target = join(root, 'snapshot')
  const b = testBindings({
    PDS_MAINTENANCE_SECRET: randomBytes(32).toString('hex'),
    PDS_MAINTENANCE_MODE: 'backup',
  })
  const mf = worker(b)
  t.after(async () => {
    await mf.dispose()
    await rm(root, { recursive: true, force: true })
  })
  const directory = (await mf.getDurableObjectNamespace('DB')).getByName('directory')
  const read = await connect('http://localhost:8787', b, 'backup', mf.dispatchFetch.bind(mf))
  await assert.rejects(
    backup(target, async (op, args) => {
      const result = await read(op, args)
      // Simulate a delayed notification from the preceding serving deployment
      // after the directory pages and blob listing have already been read.
      if (op === 'list') {
        const inserted = await directory.query([
          {
            sql: 'INSERT INTO pdsflare_deletion (incarnation,did,hiddenAt) VALUES (?,?,?)',
            args: [randomUUID(), 'did:example:pending', Date.now()],
          },
        ])
        assert.equal(inserted.changes, 1)
      }
      return result
    }),
    /Maintenance stats failed \(HTTP 409\)/,
  )
  await assert.rejects(snapshot(target, summary), /Snapshot was interrupted/)
})

test('native CLI preflight checks the signed CAR head even when the local index revision or signing key has changed', async (t) => {
  const { Secp256k1Keypair } = await import('@atproto/crypto')
  const dir = await mkdtemp(join(tmpdir(), 'pds-previous-'))
  const plc = plcFixture(),
    b = testBindings()
  const server = await native(dir, b, plc)
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  let did, head
  const old = await Secp256k1Keypair.create()
  try {
    const user = await signup(server, b)
    did = user.did
    head = await Repo.formatInitCommit(new MemoryBlockstore(), did, old, [
      {
        action: WriteOpAction.Create,
        collection: 'com.example.post',
        rkey: 'old',
        record: { $type: 'com.example.post', text: 'before migration' },
      },
    ])
    await ok(
      rpc(server, 'com.atproto.repo.importRepo', {
        token: user.accessJwt,
        body: await blocksToCarFile(head.cid, head.newBlocks),
        headers: { 'content-type': 'application/vnd.ipld.car' },
      }),
    )
  } finally {
    await server.dispose()
  }
  await assert.rejects(snapshot(dir, summary), /signing key mismatch/)
  const previousSigners = { [did]: { key: old.did(), cid: head.cid.toString() } }
  assert.equal((await snapshot(dir, summary, { previousSigners })).actors, 1)
  const db = new SQLite(join(actorPath(dir, did), 'store.sqlite'))
  db.prepare('DELETE FROM repo_block WHERE cid IN (SELECT cid FROM record)').run()
  db.close()
  await assert.rejects(
    snapshot(dir, summary, { previousSigners }),
    /missing|not found|could not find/i,
  )
})

test('upgrading a pre-Spaces snapshot preserves Kysely order, stable retries and native rollback', async (t) => {
  const { databases } = await import('../scripts/migration/source.mjs')
  const { dbs, dist } = await import('../scripts/schema.mjs')
  const { copyFile } = await import('node:fs/promises')
  const root = await mkdtemp(join(tmpdir(), 'pdsflare-pre-spaces-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const original = join(root, 'before')
  const upgraded = join(root, 'after')
  await mkdir(original)
  await mkdir(upgraded)
  for (const [role, file] of Object.entries(databases)) {
    const { getDb, getMigrator } = await import(join(dist, dbs[role], 'db/index.js'))
    const db = getDb(join(original, file))
    try {
      const migrator = getMigrator(db)
      if (role === 'directory') await migrator.migrateToOrThrow('007')
      else await migrator.migrateToLatestOrThrow()
    } finally {
      await db.close()
    }
  }
  const id = await snapshot(original, async (s) => {
    for (const db of s.databases) await copyFile(db.path, join(upgraded, databases[db.role]))
    return s.id
  })
  assert.equal(await snapshot(original, (s) => s.id), id)
  assert.equal(await snapshot(upgraded, (s) => s.id), id)
})

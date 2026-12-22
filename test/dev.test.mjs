import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { lstat, readFile, readdir, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { localDirectory } from '../scripts/dev.mjs'
import { ok } from './client.mjs'
import { localServer } from './dev-fixture.mjs'

test('the local PLC rejects other fetch destinations and invalid operations', async () => {
  using db = new DatabaseSync(':memory:')
  const dispatch = localDirectory(db)
  const send = (url) => dispatch(new Request(url, { method: 'POST', body: '{}' }))
  assert.equal((await send('https://relay.fixture.test/')).status, 403)
  assert.equal((await send('https://plc.test.fixture.test/')).status, 403)
  assert.equal((await send('https://plc.test/did:plc:abcdefghijklmnopqrstuvwx')).status, 400)
  assert.equal(db.prepare('SELECT count(*) n FROM log').get().n, 0)
})

test('dev CLI retains local accounts, keys, R2, signed PLC history and captures verification mail', async () => {
  await using local = await localServer()
  const { root, port, command } = local
  const url = 'http://127.0.0.1:' + port + '/xrpc/'
  const post = (method, body, token) =>
    fetch(url + method, {
      method: 'POST',
      headers: {
        ...(token && { authorization: 'Bearer ' + token }),
        ...(body && {
          'content-type': body instanceof Buffer ? 'application/octet-stream' : 'application/json',
        }),
      },
      body: body instanceof Buffer ? body : JSON.stringify(body),
    })
  const inviteCode = await local.start()
  assert.match(inviteCode, /^localhost-/)
  const second = await command('invite')
  assert.match(second, /^localhost-/)
  assert.notEqual(second, inviteCode)
  await assert.rejects(command(), /already owns this port/)
  await assert.rejects(command('--host', '0.0.0.0'), /Unknown option/)
  assert.equal(await command('mail'), 'No local messages yet')
  const server = await ok(fetch(url + 'com.atproto.server.describeServer'))
  assert.equal(server.inviteCodeRequired, true)
  assert.deepEqual(server.availableUserDomains, ['.test'])
  const password = randomUUID()
  const email = 'dev-fixture@example.com'
  const { did, accessJwt } = await ok(
    post('com.atproto.server.createAccount', {
      handle: 'dev-fixture.test',
      email,
      password,
      inviteCode,
    }),
  )
  await ok(post('com.atproto.server.requestEmailConfirmation', undefined, accessJwt))
  let mail
  for (let i = 0; i < 10; i++) {
    mail = await command('mail')
    if (mail.includes('confirmation code')) break
    await delay(20)
  }
  const code = mail.match(/confirmation code is ([A-Z0-9-]+)/)?.[1]
  assert.ok(code)
  const path = mail.split('\n')[1]
  assert.ok(path.startsWith(join(root, 'tmp')))
  assert.match(await readFile(path, 'utf8'), /To: dev-fixture@example\.com/)
  await ok(post('com.atproto.server.confirmEmail', { email, token: code }, accessJwt))
  const bytes = randomBytes(192)
  const { blob } = await ok(post('com.atproto.repo.uploadBlob', bytes, accessJwt))
  await ok(
    post(
      'com.atproto.repo.createRecord',
      {
        repo: did,
        collection: 'org.fixture.photo',
        validate: false,
        record: { $type: 'org.fixture.photo', image: blob },
      },
      accessJwt,
    ),
  )
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    const stat = await lstat(join(entry.parentPath, entry.name))
    assert.equal(stat.mode & 0o077, 0, entry.name)
  }
  const keys = join(root, 'keys.json')
  const before = await readFile(keys, 'utf8')
  assert.equal(await local.start(), undefined)
  assert.ok(before === (await readFile(keys, 'utf8')))
  const login = await ok(
    post('com.atproto.server.createSession', { identifier: 'dev-fixture.test', password }),
  )
  assert.equal(login.did, did)
  assert.equal(login.didDoc.id, did)
  assert.equal(login.emailConfirmed, true)
  await ok(post('com.atproto.identity.updateHandle', { handle: 'changed.test' }, login.accessJwt))
  const result = await fetch(
    url + 'com.atproto.sync.getBlob?' + new URLSearchParams({ did, cid: blob.ref.$link }),
  )
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), bytes)
  await local.stop()
  using db = new DatabaseSync(join(root, 'plc.sqlite'), { readOnly: true })
  assert.equal(db.prepare('SELECT count(*) n FROM log WHERE did = ?').get(did).n, 2)
  await rename(keys, keys + '.saved')
  await assert.rejects(command(), /Missing local keys/)
})

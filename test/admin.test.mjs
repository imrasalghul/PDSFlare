import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chmod, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { runAdmin } from '../scripts/admin.mjs'
import { localServer } from './dev-fixture.mjs'

const script = resolve('scripts/admin.mjs')
const operator =
  (cwd, env) =>
  async (args, { input, fail = false } = {}) => {
    const child = spawn(process.execPath, [script, ...args], { cwd, env, timeout: 15_000 })
    let out = '',
      err = ''
    child.stdout.on('data', (chunk) => {
      out += chunk
    })
    child.stderr.on('data', (chunk) => {
      err += chunk
    })
    child.stdin.end(input)
    const [code] = await once(child, 'close')
    for (const secret of [env.PDS_ADMIN_PASSWORD, input?.trim()].filter(Boolean)) {
      assert.ok(!(out + err).includes(secret), 'Credential echoed by CLI')
    }
    assert.equal(code, fail ? 1 : 0, fail ? undefined : err)
    if (fail) {
      assert.equal(out, '')
      return err
    }
    assert.equal(err, '')
    return JSON.parse(out)
  }

test('operator CLI creates, lists, takes down, restores, resets and deletes a local Worker account', async () => {
  await using local = await localServer()
  await local.start()
  const cwd = resolve(local.root)
  const { PDS_ADMIN_PASSWORD } = JSON.parse(await readFile(join(cwd, 'keys.json')))
  const admin = operator(cwd, { PDS_ORIGIN: local.origin, PDS_ADMIN_PASSWORD })
  const fromFile = operator(cwd, { PDS_ORIGIN: local.origin })
  const named = ['--secrets', 'keys.json']
  const handle = 'operator-fixture.test'
  const email = 'operator-fixture@example.com'
  const created = await fromFile([
    'account',
    'create',
    '--email',
    email,
    '--handle',
    handle,
    ...named,
  ])
  const { did, passwordFile } = created
  assert.match(did, /^did:plc:/)
  assert.deepEqual(Object.keys(created).sort(), ['did', 'handle', 'passwordFile'])
  const path = join(cwd, passwordFile)
  assert.equal((await stat(path)).mode & 0o777, 0o600)
  const { password } = JSON.parse(await readFile(path))
  const login = async (value) => {
    const response = await fetch(local.origin + '/xrpc/com.atproto.server.createSession', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: handle, password: value }),
    })
    return { status: response.status, data: await response.json() }
  }
  assert.equal((await login(password)).data.did, did)
  const list = () => admin(['account', 'list'])
  assert.deepEqual((await list()).accounts, [{ did, handle, email, active: true }])
  for (const command of ['delete', 'takedown', 'untakedown', 'reset-password']) {
    assert.match(await admin(['account', command, did], { fail: true }), /--yes/)
  }
  const modify = (...args) => fromFile(['account', ...args, did, '--yes', ...named])
  assert.deepEqual(await modify('takedown'), { did, takenDown: true })
  assert.equal((await list()).accounts[0].active, false)
  assert.deepEqual(await modify('takedown', '--reverse'), { did, takenDown: false })
  assert.equal((await list()).accounts[0].active, true)
  const replacement = randomUUID()
  const reset = ['account', 'reset-password', did, '--yes', '--password-stdin']
  assert.deepEqual(await admin(reset, { input: replacement + '\n' }), { did })
  assert.equal((await login(password)).status, 401)
  assert.equal((await login(replacement)).data.did, did)
  assert.deepEqual(await modify('delete'), { did, deleted: true })
  assert.deepEqual((await list()).accounts, [])
})

test('invites go to an exclusive private file and an insecure secrets file is refused', async () => {
  await using local = await localServer()
  await local.start()
  const cwd = resolve(local.root)
  const admin = operator(cwd, { PDS_ORIGIN: local.origin })
  const args = [
    'create-invites',
    '--count',
    '17',
    '--use-count',
    '2',
    '--out',
    'codes.jsonl',
    '--secrets',
    'keys.json',
  ]
  const result = await admin(args)
  assert.deepEqual(result, { count: 17, useCount: 2, inviteFile: 'codes.jsonl' })
  const path = join(cwd, result.inviteFile)
  const data = await readFile(path, 'utf8')
  assert.equal((await stat(path)).mode & 0o777, 0o600)
  const codes = data
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(new Set(codes.map((row) => row.code)).size, 17)
  assert.ok(codes.every((row) => row.useCount === 2 && row.code.startsWith('localhost-')))
  assert.match(await admin(args, { fail: true }), /never replaced/)
  assert.ok(data === (await readFile(path, 'utf8')))
  const bad = join(cwd, '.secrets.json')
  await writeFile(bad, '{"PDS_ADMIN_PASSWORD":"test-value"}')
  await chmod(bad, 0o644)
  await symlink('keys.json', join(cwd, 'linked.json'))
  const list = ['account', 'list']
  assert.match(await admin(list, { fail: true }), /Set PDS_ADMIN_PASSWORD/)
  for (const path of ['linked.json', '.secrets.json']) {
    assert.match(await admin([...list, '--secrets', path], { fail: true }), /owner-only/)
  }
})

test('pagination retains repository order and drops unrelated private admin fields', async () => {
  const did = (n) => 'did:web:user' + n + '.fixture.test'
  const repos = (...ids) => ids.map((n) => ({ did: did(n), active: true }))
  const env = { PDS_ORIGIN: 'https://pds.fixture.test', PDS_ADMIN_PASSWORD: randomUUID() }
  const pages = []
  const send = async (url, init) => {
    const { pathname, searchParams } = new URL(url)
    assert.equal(init.redirect, 'error')
    if (pathname.endsWith('listRepos')) {
      assert.ok(!init.headers.has('authorization'))
      const cursor = searchParams.get('cursor')
      pages.push(cursor)
      return Response.json(
        cursor ? { repos: repos(3) } : { repos: repos(1, 2), cursor: 'next:page' },
      )
    }
    assert.ok(init.headers.get('authorization').startsWith('Basic '))
    return Response.json({
      infos: searchParams
        .getAll('dids')
        .reverse()
        .map((did) => ({
          did,
          handle: did.slice(8),
          invites: [{ code: 'private' }],
          invitedBy: { code: 'private' },
        })),
    })
  }
  const { accounts } = await runAdmin(['account', 'list'], { env, send })
  assert.deepEqual(pages, [null, 'next:page'])
  assert.deepEqual(
    accounts.map((row) => row.did),
    [did(1), did(2), did(3)],
  )
  assert.ok(!JSON.stringify(accounts).includes('private'))
})

test('signup receives only its single-use invitation and rejected signup retires that code', async () => {
  const env = { PDS_ORIGIN: 'https://pds.fixture.test', PDS_ADMIN_PASSWORD: randomUUID() }
  const password = randomUUID()
  const code = 'fixture-' + randomUUID()
  const calls = []
  const send = async (url, init) => {
    const method = new URL(url).pathname.split('.').at(-1)
    const body = JSON.parse(init.body)
    calls.push({ method, auth: init.headers.has('authorization') })
    if (method === 'createInviteCode') return Response.json({ code })
    if (method === 'createAccount') {
      if (body.inviteCode !== code || body.password !== password)
        return new Response(null, { status: 500 })
      return Response.json({ message: password }, { status: 400 })
    }
    if (method === 'disableInviteCodes' && body.codes?.length === 1 && body.codes[0] === code) {
      return new Response(null)
    }
    return new Response(null, { status: 400 })
  }
  const args = ['account', 'create', 'actor@example.com', 'actor.test', '--password-stdin']
  await assert.rejects(
    runAdmin(args, { env, send, input: Readable.from([password]) }),
    (error) => error.message === 'server.createAccount returned HTTP 400',
  )
  assert.deepEqual(calls, [
    { method: 'createInviteCode', auth: true },
    { method: 'createAccount', auth: false },
    { method: 'disableInviteCodes', auth: true },
  ])
})

test('relay calls omit credentials and the CLI refuses redirects and untrusted diagnostics', async (t) => {
  const seen = []
  const secret = randomUUID()
  let redirect = false
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const part of request) chunks.push(part)
    seen.push({
      url: request.url,
      auth: !!request.headers.authorization,
      body: Buffer.concat(chunks).toString(),
    })
    if (redirect) response.writeHead(307, { location: '/unexpected' })
    else if (request.url.endsWith('getAccountInfo?did=did%3Aweb%3Afixture.test'))
      response.writeHead(401)
    response.end(secret)
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const origin = 'http://127.0.0.1:' + server.address().port
  const env = {
    PDS_ORIGIN: 'https://pds.fixture.test',
    PDS_ADMIN_PASSWORD: secret,
    PDS_CRAWLERS: origin,
  }
  const request = operator(process.cwd(), env)
  assert.deepEqual(await request(['request-crawl']), {
    hostname: 'pds.fixture.test',
    relays: [origin],
  })
  assert.deepEqual(seen[0], {
    url: '/xrpc/com.atproto.sync.requestCrawl',
    auth: false,
    body: '{"hostname":"pds.fixture.test"}',
  })
  const admin = operator(process.cwd(), { ...env, PDS_ORIGIN: origin })
  const remove = ['account', 'delete', 'did:web:fixture.test', '--yes']
  assert.match(await admin(remove, { fail: true }), /HTTP 401/)
  assert.ok(seen[1].auth)
  redirect = true
  assert.match(await admin(remove, { fail: true }), /redirected/)
  assert.match(await request(['request-crawl', origin], { fail: true }), /redirected/)
  assert.equal(seen.length, 4)
  assert.equal(seen.at(-1).auth, false)
  assert.ok(seen.every((row) => row.url !== '/unexpected'))
})

test('input validation fails before a request or secret disclosure', async () => {
  const secret = randomUUID()
  const env = { PDS_ORIGIN: 'https://fixture.test', PDS_ADMIN_PASSWORD: secret }
  let requests = 0
  const send = () => {
    requests++
    throw new Error(secret)
  }
  for (const url of [
    'http://pds.fixture.test',
    'https://pds.fixture.test?token=' + secret,
    'https://admin:' + secret + '@pds.fixture.test',
    'https://pds.fixture.test/path',
    'https://pds.fixture.test/#',
  ]) {
    await assert.rejects(
      runAdmin(['account', 'list'], { env: { ...env, PDS_ORIGIN: url }, send }),
      (error) => !error.message.includes(secret),
    )
  }
  for (const args of [
    ['account', 'delete', 'invalid', '--yes'],
    ['create-invites', '--count', '0'],
    ['account', 'reset-password', 'did:web:test', '--password', secret],
    ['request-crawl', 'relay.fixture.test,http://other.fixture.test'],
  ]) {
    await assert.rejects(runAdmin(args, { env, send }), (error) => !error.message.includes(secret))
  }
  assert.equal(requests, 0)
})

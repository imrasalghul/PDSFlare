import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { configure } from '../scripts/configure.mjs'
import { snapshot } from '../scripts/migration/source.mjs'
import { restore } from '../scripts/migration/import.mjs'
import { connect } from '../scripts/migration/client.mjs'
import { native } from './native.mjs'
import { ok, plcFixture, rpc, signup } from './client.mjs'
import { testBindings, worker } from './worker.mjs'

test('KMS transport signs PLC genesis through the upstream KmsKeypair', async (t) => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'secp256k1' })
  const bindings = testBindings({
    PDS_PLC_ROTATION_KEY_KMS_KEY_ID: 'alias/ephemeral-test',
    AWS_REGION: 'us-east-2',
    AWS_ACCESS_KEY_ID: 'EXAMPLE',
    AWS_SECRET_ACCESS_KEY: 'fake-secret',
    AWS_SESSION_TOKEN: 'test-only',
  })
  delete bindings.PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX
  const calls = []
  const plc = plcFixture()
  const mf = worker(bindings, {
    outboundService: async (req) => {
      if (new URL(req.url).hostname === 'plc.test') return plc.outboundService(req)
      const operation = req.headers.get('x-amz-target')
      const input = await req.json()
      calls.push(operation)
      assert.equal(req.url, 'https://kms.us-east-2.amazonaws.com/')
      assert.equal(req.method, 'POST')
      assert.match(
        req.headers.get('authorization'),
        /^AWS4-HMAC-SHA256 Credential=EXAMPLE\/\d{8}\/us-east-2\/kms\/aws4_request,/,
      )
      assert.equal(req.headers.get('x-amz-security-token'), 'test-only')
      assert.equal(req.headers.get('content-type'), 'application/x-amz-json-1.1')
      assert.equal(input.KeyId, bindings.PDS_PLC_ROTATION_KEY_KMS_KEY_ID)
      if (operation === 'TrentService.GetPublicKey') {
        return Response.json({
          PublicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
        })
      }
      assert.equal(operation, 'TrentService.Sign')
      assert.equal(input.SigningAlgorithm, 'ECDSA_SHA_256')
      const signature = sign('sha256', Buffer.from(input.Message, 'base64'), privateKey)
      return Response.json({ Signature: signature.toString('base64') })
    },
  })
  t.after(() => mf.dispose())
  const { did } = await signup(mf, bindings)
  // plcFixture checks the submitted operation against its actual rotation key.
  assert.ok(plc.docs.has(did))
  assert.deepEqual(calls, ['TrentService.GetPublicKey', 'TrentService.Sign'])
})

// Disposable loopback sink. It accepts no external connections and never sends
// mail. The Node SMTP client, MIME generation and PDS handlers run in workerd.
async function smtpFixture(t) {
  const mail = []
  const sockets = new Set()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.write('220 fixture ESMTP\r\n')
    let pending = ''
    let message
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      pending += chunk
      while (pending.includes('\r\n')) {
        const end = pending.indexOf('\r\n')
        const line = pending.slice(0, end)
        pending = pending.slice(end + 2)
        if (message) {
          if (line !== '.') {
            message.push(line)
            continue
          }
          mail.push(message.join('\n'))
          message = undefined
          socket.write('250 queued\r\n')
        } else if (line.startsWith('EHLO ')) socket.write('250-fixture\r\n250 AUTH PLAIN\r\n')
        else if (line.startsWith('AUTH PLAIN ')) socket.write('235 authenticated\r\n')
        else if (line === 'DATA') {
          message = []
          socket.write('354 send body\r\n')
        } else if (line === 'QUIT') socket.end('221 bye\r\n')
        else socket.write('250 OK\r\n')
      }
    })
  })
  await new Promise((resolve, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => {
    for (const socket of sockets) socket.destroy()
    server.close()
  })
  return {
    url:
      'smtp://test:fixture@localhost:' +
      server.address().port +
      '/?pool=true&connectionTimeout=3000&socketTimeout=3000&greetingTimeout=3000',
    mail,
  }
}

test('account and moderation messages reach a disposable local SMTP sink', async (t) => {
  const { url, mail } = await smtpFixture(t)
  const bindings = testBindings({
    PDS_EMAIL_SMTP_URL: url,
    PDS_EMAIL_FROM_ADDRESS: 'accounts@fixture.test',
    PDS_MODERATION_EMAIL_SMTP_URL: url,
    PDS_MODERATION_EMAIL_ADDRESS: 'moderation@fixture.test',
  })
  const mf = worker(bindings, { outboundService: plcFixture().outboundService })
  t.after(() => mf.dispose())
  const { accessJwt: token, did } = await signup(mf, bindings)
  await ok(rpc(mf, 'com.atproto.server.requestEmailConfirmation', { token, method: 'POST' }))
  assert.equal(mail.length, 1)
  assert.match(mail[0], /From: accounts@fixture\.test/i)
  assert.match(mail[0], /To: alice\.test@example\.com/i)
  assert.match(mail[0], /Content-Type: text\/html/i)
  assert.match(mail[0], /Content-Type: text\/plain/i)
  const code = mail[0].match(/email confirmation code is ([A-Z0-9-]+)/i)?.[1]
  assert.ok(code)
  await ok(
    rpc(mf, 'com.atproto.server.confirmEmail', {
      token,
      body: { email: 'alice.test@example.com', token: code },
    }),
  )
  const session = await ok(rpc(mf, 'com.atproto.server.getSession', { token }))
  assert.equal(session.emailConfirmed, true)
  const sent = await ok(
    rpc(mf, 'com.atproto.admin.sendEmail', {
      admin: bindings.PDS_ADMIN_PASSWORD,
      body: {
        senderDid: 'did:web:pds.fixture.org',
        recipientDid: did,
        content: '<p>Local fixture</p>',
        subject: 'Fixture message',
      },
    }),
  )
  assert.equal(sent.sent, true)
  assert.equal(mail.length, 2)
  assert.match(mail[1], /From: moderation@fixture\.test/i)
  assert.match(mail[1], /Subject: Fixture message/i)
})

test('a mail endpoint cannot use HTTP or an HTTP proxy', async (t) => {
  for (const url of [
    'https://mail.fixture.test/send',
    'smtps://mail.fixture.test?proxy=https://proxy.fixture.test',
  ]) {
    const mf = worker(
      testBindings({
        PDS_EMAIL_FROM_ADDRESS: 'accounts@fixture.test',
        PDS_EMAIL_SMTP_URL: url,
        PDS_LOCAL_DIAGNOSTICS: 'false',
      }),
    )
    t.after(() => mf.dispose())
    const response = await rpc(mf, '_health')
    assert.equal(response.status, 500)
    const error = await response.text()
    assert.match(error, /Expected a direct SMTP or SMTPS submission URL/)
    assert.ok(!error.includes(url))
  }
})

test('native SMTP imports default to send_email and enforce its policy for both sender classes', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pds-legacy-mail-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const source = join(directory, 'source.env')
  const keys = testBindings()
  const settings = [
    'PDS_HOSTNAME=source.fixture.test',
    'PDS_EMAIL_FROM_ADDRESS=Accounts <accounts@fixture.test>',
    'PDS_EMAIL_SMTP_URL=smtps://fixture:example@mail.fixture.test:465',
    'PDS_MODERATION_EMAIL_ADDRESS=moderation@fixture.test',
    'PDS_MODERATION_EMAIL_SMTP_URL=smtps://fixture:example@mail.fixture.test:465',
  ]
  for (const key of [
    'PDS_JWT_SECRET',
    'PDS_ADMIN_PASSWORD',
    'PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX',
  ]) {
    settings.push(key + '=' + keys[key])
  }
  await writeFile(source, settings.join('\n'), { mode: 0o600 })
  await configure(['import', '--env', source, '--out', directory], () => {})
  const { vars } = JSON.parse(await readFile(join(directory, '.deployment.json')))
  const secrets = JSON.parse(await readFile(join(directory, '.secrets.json')))
  assert.equal(secrets.PDS_EMAIL_SMTP_URL, undefined)
  assert.equal(secrets.PDS_MODERATION_EMAIL_SMTP_URL, undefined)
  // Use a real, initialized native directory. Imported profiles must refuse
  // to serve if an operator selects an empty namespace by mistake.
  const root = await mkdtemp(join(directory, 'native-'))
  const sourcePds = await native(root, secrets, plcFixture())
  await sourcePds.dispose()
  assert.equal(vars.PDS_REQUIRE_RESTORE, 'true')
  const maintenance = testBindings({ ...vars, ...secrets })
  delete vars.PDS_MAINTENANCE_MODE
  delete secrets.PDS_MAINTENANCE_SECRET
  const bindings = testBindings({ ...vars, ...secrets, PDS_LOCAL_DIAGNOSTICS: 'false' })
  for (const permitModeration of [true, false]) {
    const resourcePersistencePath = join(directory, 'instance-' + permitModeration)
    const importer = worker(maintenance, { resourcePersistencePath })
    try {
      const send = await connect(
        'http://localhost:8787',
        maintenance,
        'import',
        importer.dispatchFetch.bind(importer),
      )
      await snapshot(root, (input) => restore(input, send))
    } finally {
      await importer.dispose()
    }
    const allowed = ['accounts@fixture.test']
    if (permitModeration) allowed.push(bindings.PDS_MODERATION_EMAIL_ADDRESS)
    const mf = worker(bindings, {
      resourcePersistencePath,
      // Miniflare stores these messages locally. No remote binding or SMTP URL.
      email: {
        send_email: [
          {
            name: 'EMAIL',
            allowed_sender_addresses: allowed,
            allowed_destination_addresses: ['alice.test@example.com'],
          },
        ],
      },
      outboundService: plcFixture().outboundService,
    })
    t.after(() => mf.dispose())
    const { accessJwt: token, did } = await signup(mf, bindings)
    await ok(rpc(mf, 'com.atproto.server.requestEmailConfirmation', { token, method: 'POST' }))
    const moderation = await rpc(mf, 'com.atproto.admin.sendEmail', {
      admin: bindings.PDS_ADMIN_PASSWORD,
      body: {
        senderDid: 'did:web:pds.fixture.org',
        recipientDid: did,
        content: '<p>Local fixture</p>',
      },
    })
    if (permitModeration) assert.equal((await ok(moderation)).sent, true)
    else assert.equal(moderation.status, 500)
  }
})

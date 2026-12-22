import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseEnv, promisify } from 'node:util'
import test from 'node:test'
import { secp256k1 } from '@noble/curves/secp256k1'
import { configure, nativeSettings } from '../scripts/configure.mjs'
import { connect } from '../scripts/migration/client.mjs'
import { worker } from './worker.mjs'

const run = promisify(execFile)
const cli = resolve('scripts/configure.mjs')
const secret = () => randomBytes(32).toString('hex')
const plc = 'PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX'
const fresh = ['fresh', '--hostname', 'pds.example.com']
const keys = () => [
  'PDS_HOSTNAME=source.example.com',
  'PDS_JWT_SECRET=' + secret(),
  'PDS_ADMIN_PASSWORD=' + secret(),
  plc + '=' + Buffer.from(secp256k1.utils.randomSecretKey()).toString('hex'),
]

async function manifest(pub) {
  const { stdout } = await run(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      [
        "import { WorkerConfigSchema } from '@cloudflare/config'",
        "import config from './cloudflare.config.ts'",
        'console.log(JSON.stringify(WorkerConfigSchema.parse(config.worker)))',
      ].join('\n'),
    ],
    { env: { PDSFLARE_CONFIG: pub } },
  )
  return JSON.parse(stdout)
}

async function fixture(t, lines = []) {
  const dir = await mkdtemp(join(tmpdir(), 'pds-configure-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const input = join(dir, 'source.env')
  const out = join(dir, 'target')
  const pub = join(out, '.deployment.json')
  const priv = join(out, '.secrets.json')
  const text = lines.join('\r\n') + '\r\n'
  await writeFile(input, text, { mode: 0o600 })
  const args = ['import', '--env', input, '--out', out]
  async function load() {
    const config = JSON.parse(await readFile(pub))
    const secrets = JSON.parse(await readFile(priv))
    for (const path of [pub, priv]) assert.equal((await stat(path)).mode & 0o777, 0o600)
    assert.equal((await stat(out)).mode & 0o777, 0o700)
    assert.equal(await readFile(input, 'utf8'), text)
    // Load the real config in a separate process with no ambient credentials.
    const worker = await manifest(pub)
    const { env } = worker
    const names = (type) => Object.keys(env).filter((k) => env[k].type === type)
    assert.deepEqual(names('secret').sort(), Object.keys(secrets).sort())
    assert.equal(env.BLOBS.name, config.bucket)
    assert.equal(env.EMAIL.type, 'send-email')
    for (const value of Object.values(secrets)) {
      assert.equal(typeof value, 'string')
      assert.ok(
        !JSON.stringify(worker).includes(value),
        'A secret was copied to the deployment manifest',
      )
    }
    const vars = Object.fromEntries(names('text').map((k) => [k, env[k].value]))
    return {
      config,
      secrets,
      bindings: { ...vars, ...secrets },
      source: parseEnv(text),
      senders: env.EMAIL.allowedSenderAddresses,
    }
  }
  return { args, out, priv, pub, load }
}

test('all native settings are classified exactly once and documented', async () => {
  const source = await readFile('node_modules/@atproto/pds/dist/config/env.js', 'utf8')
  const keys = [...source.matchAll(/env(?:Int|Bool|Str|List)\('(PDS_\w+)'\)/g)].map((m) => m[1])
  assert.equal(keys.length, 110)
  assert.deepEqual([...nativeSettings].sort(), keys.sort())
  const docs = await readFile('docs/configuration.md', 'utf8')
  assert.deepEqual(
    keys.filter((k) => !docs.includes('\x60' + k + '\x60')),
    [],
  )
})

test('fresh CLI creates private independent secrets and a working invite-only PDS', async (t) => {
  const { out, load } = await fixture(t)
  const { stdout, stderr } = await run(process.execPath, [
    cli,
    ...fresh,
    '--email',
    'Accounts <accounts@example.com>',
    '--moderation-email',
    'mod@example.com',
    '--worker',
    'alice-pds',
    '--out',
    out,
  ])
  const { config, secrets, bindings, senders } = await load()
  assert.equal(config.bucket, 'alice-pds-blobs')
  assert.deepEqual(config.routes, ['pds.example.com/*', '*.pds.example.com/*'])
  assert.equal(config.vars.PDS_EMAIL_FROM_ADDRESS, 'Accounts <accounts@example.com>')
  assert.equal(config.vars.PDS_MODERATION_EMAIL_ADDRESS, 'mod@example.com')
  assert.deepEqual(senders, ['accounts@example.com', 'mod@example.com'])
  assert.equal(config.vars.PDS_RATE_LIMITS_ENABLED, 'true')
  assert.equal(config.vars.PDS_MAINTENANCE_MODE, undefined)
  assert.equal(bindings.PDS_BSKY_CHAT_DID, undefined)
  assert.equal(bindings.PDS_BSKY_CHAT_URL, undefined)
  assert.equal(new Set(Object.values(secrets)).size, 6)
  assert.ok(secp256k1.utils.isValidSecretKey(secrets[plc]))
  for (const value of Object.values(secrets)) {
    assert.match(value, /^[a-f0-9]{64}$/)
    assert.ok(!(stdout + stderr).includes(value))
  }
  assert.match(stderr, /PDS_BLOB_UPLOAD_LIMIT reduced to 100000000/)
  const mf = worker(bindings, {
    email: { send_email: [{ name: 'EMAIL', allowed_sender_addresses: senders }] },
  })
  t.after(() => mf.dispose())
  const response = await mf.dispatchFetch(
    'https://pds.example.com/xrpc/com.atproto.server.describeServer',
  )
  assert.equal(response.status, 200)
  const info = await response.json()
  assert.equal(info.did, 'did:web:pds.example.com')
  assert.equal(info.blobUploadLimit, 100000000)
  assert.equal(info.inviteCodeRequired, true)
})

test('prebuilt cf dry run accepts JSON secrets and the restricted email binding without credentials', async (t) => {
  const { args, out, load } = await fixture(t, [...keys(), 'PDS_DPOP_SECRET=' + secret()])
  await configure([...args, '--route', 'stage.example.com/*'], () => {})
  const { secrets } = await load()
  const HOME = join(out, 'home')
  await mkdir(HOME)
  await symlink(resolve('dist'), join(out, 'dist'))
  const options = { cwd: out, env: { HOME, PATH: process.env.PATH } }
  await run(process.execPath, [resolve('scripts/output.mjs')], options)
  const result = await run(
    resolve('node_modules/.bin/cf'),
    ['deploy', '--prebuilt', '--dry-run', '--secrets-file', '.secrets.json'],
    options,
  )
  const log = result.stdout + result.stderr
  assert.match(log, /dry run/i)
  for (const value of Object.values(secrets)) assert.ok(!log.includes(value))
})

test('config accepts the AWS region fallback, deduplicates senders and refuses public bypass IPs', async (t) => {
  const { out, pub } = await fixture(t)
  await mkdir(out)
  const config = {
    vars: {
      PDS_EMAIL_FROM_ADDRESS: 'A Name <mail@example.com>',
      PDS_MODERATION_EMAIL_ADDRESS: 'mail@example.com',
    },
    secrets: ['AWS_DEFAULT_REGION'],
  }
  await writeFile(pub, JSON.stringify(config))
  const { env } = await manifest(pub)
  assert.deepEqual(env.EMAIL.allowedSenderAddresses, ['mail@example.com'])
  assert.equal(env.AWS_DEFAULT_REGION.type, 'secret')
  config.vars.PDS_RATE_LIMIT_BYPASS_IPS = '192.0.2.1'
  await writeFile(pub, JSON.stringify(config))
  await assert.rejects(manifest(pub), /Invalid public Worker setting/)
})

test('import CLI retains service identity and private credentials on an isolated stage route', async (t) => {
  const smtp = 'smtps://user:' + secret() + '@relay.example.org:465'
  const legacy = secret()
  const input = keys()
  input[2] = "export PDS_ADMIN_PASSWORD='$(echo no) # " + secret() + "' # literal"
  const lines = [
    '# Synthetic native configuration',
    ...input,
    'PDS_DPOP_SECRET=' + secret(),
    'PDS_ENTRYWAY_ADMIN_TOKEN=' + secret(),
    'PDS_RATE_LIMIT_BYPASS_IPS=192.0.2.10',
    'PDS_RATE_LIMIT_BYPASS_KEY=' + secret(),
    'PDS_HCAPTCHA_SITE_KEY=site',
    'PDS_HCAPTCHA_TOKEN_SALT=' + secret(),
    'PDS_HCAPTCHA_SECRET_KEY=' + secret(),
    'PDS_EMAIL_FROM_ADDRESS=test@example.com',
    'PDS_EMAIL_SMTP_URL=' + smtp,
    'PDS_MODERATION_EMAIL_SMTP_URL=' + smtp,
    'PDS_DATA_DIRECTORY=/old/path',
    'PDS_BLOBSTORE_S3_BUCKET=old-bucket',
    'PDS_BLOBSTORE_S3_SECRET_ACCESS_KEY=' + legacy,
    'PDS_REDIS_SCRATCH_PASSWORD=' + legacy,
    'PDS_MAX_REPO_IMPORT_SIZE=314572800',
    'PDS_BLOB_UPLOAD_LIMIT=5242880',
    'PDS_SERVICE_HANDLE_DOMAINS=.users.example.com,.other.example.org',
    'PDS_PRIMARY_COLOR="#abcdef"',
    'LOG_ENABLED=true',
    'PDS_INVITE_REQUIRED=1',
    'PDS_DISABLE_SSRF_PROTECTION=0',
  ]
  const { args, load } = await fixture(t, lines)
  const { stdout, stderr } = await run(process.execPath, [
    cli,
    ...args,
    '--route',
    'stage.example.com/*',
    '--zone-limit',
    '200000000',
    '--bucket',
    'new-bucket',
  ])
  const { config, secrets, source, bindings } = await load()
  const log = stdout + stderr
  for (const key of Object.keys(secrets)) {
    if (!['PDS_KEY_ENCRYPTION_SECRET', 'PDS_MAINTENANCE_SECRET'].includes(key))
      assert.equal(secrets[key], source[key])
    assert.ok(!log.includes(secrets[key]))
  }
  assert.equal(Object.keys(secrets).length, 11)
  for (const value of [legacy, smtp, 'old-bucket', '/old/path']) {
    assert.ok(!(log + JSON.stringify(bindings)).includes(value))
  }
  assert.equal(config.hostname, source.PDS_HOSTNAME)
  assert.equal(config.bucket, 'new-bucket')
  assert.deepEqual(config.routes, ['stage.example.com/*'])
  assert.equal(config.vars.PDS_PRIMARY_COLOR, '#abcdef')
  assert.equal(config.vars.PDS_EMAIL_FROM_ADDRESS, 'test@example.com')
  assert.equal(config.vars.PDS_BLOB_UPLOAD_LIMIT, '5242880')
  assert.equal(config.vars.PDS_MAX_REPO_IMPORT_SIZE, '200000000')
  assert.equal(config.vars.PDS_MAINTENANCE_MODE, 'import')
  assert.match(stderr, /SMTP URLs omitted/)
  assert.match(stderr, /Stage S3 blobs/)
  const mf = worker(bindings)
  t.after(() => mf.dispose())
  assert.equal((await mf.dispatchFetch('https://stage.example.com/')).status, 503)
  const client = await connect(
    'https://stage.example.com',
    {
      ...source,
      PDS_MAINTENANCE_SECRET: secrets.PDS_MAINTENANCE_SECRET,
    },
    'import',
    (url, init) => mf.dispatchFetch(url, init),
  )
  assert.equal(typeof client, 'function')
})

test('explicit TLS submission, native key retention and custom wildcard routes', async (t) => {
  const smtp = 'smtp://user:' + secret() + '@mail.example.com:587?requireTLS=true'
  const { args, load } = await fixture(t, [
    ...keys(),
    'PDS_EMAIL_SMTP_URL=' + smtp,
    'PDS_SERVICE_HANDLE_DOMAINS=.people.example.com,.users.example.org',
    'PDS_KEY_ENCRYPTION_SECRET=' + secret(),
    'PDS_MAINTENANCE_SECRET=' + secret(),
  ])
  await configure([...args, '--keep-smtp'], () => {})
  const { config, source, secrets } = await load()
  assert.equal(secrets.PDS_EMAIL_SMTP_URL, smtp)
  assert.equal(secrets.PDS_DPOP_SECRET, undefined)
  assert.equal(secrets.PDS_KEY_ENCRYPTION_SECRET, source.PDS_KEY_ENCRYPTION_SECRET)
  assert.equal(secrets.PDS_MAINTENANCE_SECRET, source.PDS_MAINTENANCE_SECRET)
  assert.deepEqual(config.routes, [
    'source.example.com/*',
    '*.people.example.com/*',
    '*.users.example.org/*',
  ])
  assert.equal(config.vars.PDS_BLOB_UPLOAD_LIMIT, '5242880')
})

test('Chat is an optional public service independent of the AppView', async (t) => {
  const chat = {
    PDS_BSKY_CHAT_DID: 'did:web:chat.example.org',
    PDS_BSKY_CHAT_URL: 'https://messages.example.org',
  }
  const lines = Object.entries(chat).map(([k, v]) => k + '=' + v)
  const { args, load } = await fixture(t, [...keys(), ...lines])
  await configure(args, () => {})
  const { config, bindings, secrets } = await load()
  for (const [key, value] of Object.entries(chat)) {
    assert.equal(config.vars[key], value)
    assert.equal(bindings[key], value)
    assert.ok(!(key in secrets))
  }
  assert.equal(bindings.PDS_BSKY_APP_VIEW_URL, undefined)
  assert.equal(bindings.PDS_BSKY_APP_VIEW_DID, undefined)
})

test('rejects incomplete or invalid Chat settings without exposing sensitive URLs', async (t) => {
  const did = 'PDS_BSKY_CHAT_DID=did:web:chat.example.org'
  const url = 'PDS_BSKY_CHAT_URL=https://messages.example.org'
  const sensitive = secret()
  for (const [lines, reason] of [
    [[did], /Incomplete settings/],
    [[url], /Incomplete settings/],
    [[did, 'PDS_BSKY_CHAT_URL='], /Incomplete settings/],
    [[url, 'PDS_BSKY_CHAT_DID=chat.example.org'], /Invalid DID/],
    [[url, 'PDS_BSKY_CHAT_DID="did:web:chat.example.org#bsky_chat"'], /Invalid DID/],
    [[did, 'PDS_BSKY_CHAT_URL=http://messages.example.org'], /HTTPS URL/],
    [[did, 'PDS_BSKY_CHAT_URL=https://user:' + sensitive + '@messages.example.org'], /HTTPS URL/],
    [[did, url + '?token=' + sensitive], /HTTPS URL/],
    [[did, 'PDS_BSKY_CHAT_URL="https://messages.example.org#service"'], /HTTPS URL/],
  ]) {
    const { args, out } = await fixture(t, [...keys(), ...lines])
    await assert.rejects(
      configure(args, () => {}),
      (err) => reason.test(err.message) && !err.message.includes(sensitive),
    )
    await assert.rejects(stat(out), { code: 'ENOENT' })
  }
})

test('KMS retains the selected key and binds only credentials used by the Worker', async (t) => {
  const { args, load } = await fixture(t, [
    ...keys().slice(0, -1),
    'PDS_PLC_ROTATION_KEY_KMS_KEY_ID=alias/pds',
    'AWS_DEFAULT_REGION=us-east-1',
    'AWS_ACCESS_KEY_ID=' + secret(),
    'AWS_SECRET_ACCESS_KEY=' + secret(),
    'AWS_SESSION_TOKEN=' + secret(),
  ])
  await configure(
    [...args, '--route', 'stage.example.com/*', '--route', 'stage.example.org/*'],
    () => {},
  )
  const { config, secrets, source } = await load()
  assert.deepEqual(config.routes, ['stage.example.com/*', 'stage.example.org/*'])
  assert.equal(config.vars.PDS_PLC_ROTATION_KEY_KMS_KEY_ID, 'alias/pds')
  assert.ok(!(plc in secrets))
  assert.equal(secrets.AWS_DEFAULT_REGION, undefined)
  assert.equal(secrets.AWS_REGION, 'us-east-1')
  for (const k of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN'])
    assert.equal(secrets[k], source[k])
})

test('refuses overwrite and cleans up a partial output pair', async (t) => {
  const { out, pub, priv } = await fixture(t)
  const args = [...fresh, '--out', out]
  await configure(args, () => {})
  const old = await readFile(priv)
  await assert.rejects(
    configure(args, () => {}),
    /already exists/,
  )
  assert.deepEqual(await readFile(priv), old)
  await rm(priv)
  await writeFile(pub, 'keep')
  await assert.rejects(
    configure(args, () => {}),
    /already exists/,
  )
  await assert.rejects(stat(priv), { code: 'ENOENT' })
  assert.equal(await readFile(pub, 'utf8'), 'keep')
})

test('invalid settings, insecure public defaults and malformed input fail before writing or disclosing values', async (t) => {
  const sensitive = secret()
  for (const entry of [
    'PDS_INVITE_REQUIRED=false',
    'PDS_DEV_MODE=true',
    'PDS_UNSAFE_DISABLE_INVITE_CODES=1',
    'PDS_DISABLE_SSRF_PROTECTION=true',
    'PDS_DISABLE_IP_RATE_LIMITS=true',
    'PDS_RATE_LIMITS_ENABLED=0',
    'PDS_UNKNOWN_SECRET=' + sensitive,
    'PDS_DPOP_SECRET=bad-key',
    'PDS_JWT_SECRET=' + sensitive,
    'PDS_HCAPTCHA_SECRET_KEY=' + sensitive,
    'PDS_APP_NAME=bad',
    'PDS_BLOB_UPLOAD_LIMIT=0',
    'PDS_CRAWLERS=https://user:' + sensitive + '@example.com',
    'PDS_DID_PLC_URL=https://plc.test/?token=' + sensitive,
    'PDS_PLC_ROTATION_KEY_KMS_KEY_ID=alias/different',
    'PDS_EMAIL_SMTP_URL=smtp://relay.test:25',
    'PDS_SERVICE_NAME="unfinished',
    'PDS_SERVICE_NAME=abc#' + sensitive,
    'PDS_HOSTNAME',
    'PDS_EMAIL_FROM_ADDRESS=alice@example.com,bob@example.org',
  ]) {
    const { args, out } = await fixture(t, [...keys(), entry])
    if (entry.startsWith('PDS_EMAIL_SMTP_URL=')) args.push('--keep-smtp')
    await assert.rejects(
      configure(args, () => {}),
      (err) => !err.message.includes(sensitive),
      entry,
    )
    await assert.rejects(stat(out), { code: 'ENOENT' })
  }
  const { args, out } = await fixture(t, keys().slice(0, -1))
  await assert.rejects(
    configure(args, () => {}),
    /rotation key/,
  )
  await assert.rejects(
    configure([...fresh, '--route', '*/*', '--out', out], () => {}),
    /route/,
  )
  await assert.rejects(
    configure([...fresh, '--zone-limit', '100MB', '--out', out], () => {}),
    /zone-limit/,
  )
})

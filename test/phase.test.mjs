import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm, readFile, writeFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configure } from '../scripts/configure.mjs'
import { phase, profile } from '../scripts/phase.mjs'
import { testBindings, worker } from './worker.mjs'

test('deployment phases keep all long-lived credentials, change routes explicitly and rotate maintenance access', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pds-modes-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const [imp, serving, backup, ops, final] = ['imp', 'serve', 'backup', 'ops', 'final'].map(
    (name) => join(root, name),
  )
  const env = join(root, 'native.env')
  const b = testBindings()
  await writeFile(
    env,
    [
      'PDS_HOSTNAME=pds.example.com',
      'PDS_JWT_SECRET=' + b.PDS_JWT_SECRET,
      'PDS_ADMIN_PASSWORD=' + b.PDS_ADMIN_PASSWORD,
      'PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX=' + b.PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX,
    ].join('\n'),
  )
  await configure(['import', '--env', env, '--route', 'move.example.com/*', '--out', imp], () => {})
  const first = await profile(imp)
  assert.equal(first.settings.vars.PDS_REQUIRE_RESTORE, 'true')
  await assert.rejects(phase(['serve', '--from', imp, '--out', serving]), /canonical/)
  const change = (mode, from, to, ...options) =>
    phase([mode, '--from', from, '--out', to, ...options])
  await change('serve', imp, serving, '--canonical')
  const second = await profile(serving)
  assert.deepEqual(second.settings.routes, ['pds.example.com/*', '*.pds.example.com/*'])
  assert.ok(!second.settings.vars.PDS_MAINTENANCE_MODE)
  const { PDS_MAINTENANCE_SECRET, ...persistent } = first.secrets
  assert.deepEqual(second.secrets, persistent)
  await change('backup', serving, backup)
  await change('ops', backup, ops)
  const after = await profile(backup),
    repair = await profile(ops)
  assert.equal(
    new Set([
      PDS_MAINTENANCE_SECRET,
      after.secrets.PDS_MAINTENANCE_SECRET,
      repair.secrets.PDS_MAINTENANCE_SECRET,
    ]).size,
    3,
  )
  await change('serve', ops, final)
  assert.deepEqual(await profile(final), second)
  await assert.rejects(change('backup', final, backup), /already exists/)
  assert.deepEqual(await profile(imp), first)
  const file = join(imp, '.secrets.json')
  assert.equal(
    JSON.parse(await readFile(file)).PDS_KEY_ENCRYPTION_SECRET,
    persistent.PDS_KEY_ENCRYPTION_SECRET,
  )
  await chmod(file, 0o644)
  await assert.rejects(profile(imp), /owner-only/)
  // An accidental Workers namespace change cannot serve an empty replacement.
  const empty = worker({ ...b, ...second.settings.vars, ...second.secrets })
  t.after(() => empty.dispose())
  const res = await empty.dispatchFetch('http://localhost:8787/xrpc/_health')
  assert.equal(res.status, 503)
  assert.deepEqual(await res.json(), { version: '0.4.7003', error: 'Service Unavailable' })
})

test('health returns the pinned error contract on failure of an active SQLite store', async (t) => {
  const mf = worker(testBindings({ PDS_LOCAL_DIAGNOSTICS: 'false' }))
  t.after(() => mf.dispose())
  const health = () => mf.dispatchFetch('http://localhost:8787/xrpc/_health')
  const before = await health()
  assert.equal(before.status, 200)
  const { version } = await before.json()
  const db = (await mf.getDurableObjectNamespace('DB')).getByName('directory')
  // Fault injection is confined to the disposable in-memory test namespace.
  await db.query([
    { sql: 'ALTER TABLE spaces_migration_stats RENAME TO unavailable_test', args: [] },
  ])
  const unavailable = await health()
  assert.equal(unavailable.status, 503)
  assert.deepEqual(await unavailable.json(), { version, error: 'Service Unavailable' })
  await db.query([
    { sql: 'ALTER TABLE unavailable_test RENAME TO spaces_migration_stats', args: [] },
  ])
  const after = await health()
  assert.equal(after.status, 200)
  assert.equal((await after.json()).version, version)
})

test('installed migration CLI uses separate Worker profiles for a host move and native rollback', async (t) => {
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const { mkdir } = await import('node:fs/promises')
  const { native } = await import('./native.mjs')
  const { plcFixture, signup, ok, rpc } = await import('./client.mjs')
  const root = await mkdtemp(join(tmpdir(), 'pds-cli-'))
  const [src, imp, serving, backup, restored, settings] = [
    'source',
    'import',
    'live',
    'backup',
    'restore',
    'pds.env',
  ].map((name) => join(root, name))
  const b = testBindings(),
    plc = plcFixture()
  await mkdir(src)
  const keys = ['PDS_ADMIN_PASSWORD', 'PDS_JWT_SECRET', 'PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX']
  await writeFile(
    settings,
    ['PDS_HOSTNAME=pds.example.com', ...keys.map((k) => k + '=' + b[k])].join('\n'),
    { mode: 0o600 },
  )
  let current = await native(src, b, plc, {
    hostname: 'pds.example.com',
    serviceHandleDomains: ['.test'],
  })
  t.after(async () => {
    await current.dispose()
    await rm(root, { recursive: true, force: true })
  })
  const { did, accessJwt: token } = await signup(current, b)
  await configure(
    ['import', '--env', settings, '--out', imp, '--route', 'migration.example.com/*'],
    () => {},
  )
  await phase(['serve', '--from', imp, '--out', serving, '--canonical'])
  await phase(['backup', '--from', serving, '--out', backup])
  async function change(dir) {
    await current.dispose()
    const { settings, secrets } = await profile(dir)
    current = worker(
      { ...b, ...settings.vars, ...secrets, PDS_HOSTNAME: settings.hostname },
      {
        host: '127.0.0.1',
        email: { send_email: [{ name: 'EMAIL' }] },
        resourceTmpPath: join(root, 'tmp'),
        outboundService: plc.outboundService,
        resourcePersistencePath: join(root, 'workerd'),
      },
    )
    return (await current.ready).origin
  }
  const run = async (PDS_ORIGIN, ...args) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['scripts/migrate.mjs', ...args],
      { env: { PDS_ORIGIN } },
    )
    assert.match(stdout, /actors: 1/)
    for (const k of keys) assert.ok(!stdout.includes(b[k]))
  }
  const origin = await change(imp)
  await run(origin, 'check', src)
  await run(origin, 'import', src, settings, '--profile', imp)
  await change(serving)
  assert.equal((await ok(rpc(current, 'com.atproto.server.getSession', { token }))).did, did)
  await run(await change(backup), 'backup', restored, '--profile', backup)
  await current.dispose()
  current = await native(restored, b, plc, {
    hostname: 'pds.example.com',
    serviceHandleDomains: ['.test'],
  })
  assert.equal((await ok(rpc(current, 'com.atproto.server.getSession', { token }))).did, did)
})

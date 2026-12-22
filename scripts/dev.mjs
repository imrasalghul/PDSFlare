import { once } from 'node:events'
import { lstat, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { formatDidDoc, opToData, validateOperationLog } from '@did-plc/lib'
import { testBindings, worker } from '../test/worker.mjs'

const usage = 'node scripts/dev.mjs [invite|mail] [--port 8787]'
const secretNames = [
  'PDS_KEY_ENCRYPTION_SECRET',
  'PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX',
  'PDS_ADMIN_PASSWORD',
  'PDS_JWT_SECRET',
]

async function check(path, kind) {
  const stat = await lstat(path).catch((error) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!stat) return false
  if (
    !stat[kind]() ||
    stat.uid !== process.getuid() ||
    stat.mode & 0o077 ||
    (kind === 'isFile' && stat.nlink !== 1)
  ) {
    throw new Error('Expected a private, owner-only path at ' + path)
  }
  return true
}

async function prepare(root) {
  for (const path of ['.pdsflare', '.pdsflare/dev', root]) {
    if (!(await check(path, 'isDirectory'))) await mkdir(path, { mode: 0o700 })
  }
  const path = join(root, 'keys.json')
  const first = !(await check(path, 'isFile'))
  if (first) {
    if ((await readdir(root)).length) throw new Error('Missing local keys for existing state')
    const generated = testBindings()
    const keys = Object.fromEntries(secretNames.map((key) => [key, generated[key]]))
    await writeFile(path, JSON.stringify(keys) + '\n', { mode: 0o600, flag: 'wx', flush: true })
  }
  const keys = JSON.parse(await readFile(path, 'utf8'))
  if (
    Object.keys(keys).length !== secretNames.length ||
    secretNames.some((name) => typeof keys[name] !== 'string' || !/^[a-f0-9]{64}$/.test(keys[name]))
  ) {
    throw new Error('Invalid local keys')
  }
  for (const path of [join(root, 'state'), join(root, 'tmp')]) {
    if (!(await check(path, 'isDirectory'))) await mkdir(path, { mode: 0o700 })
  }
  if (
    !(await check(join(root, 'plc.sqlite'), 'isFile')) &&
    (await readdir(join(root, 'state'))).length
  ) {
    throw new Error('Missing local PLC for existing state')
  }
  return { keys, first }
}

// This is the entire fetch network of the local Worker. Validate and store
// only signed, ordered operations for the private PLC directory.
export function localDirectory(db) {
  db.exec('CREATE TABLE IF NOT EXISTS log (did TEXT, seq INTEGER, op TEXT, PRIMARY KEY (did, seq))')
  const select = db.prepare('SELECT op FROM log WHERE did = ? ORDER BY seq')
  const append = db.prepare('INSERT OR IGNORE INTO log VALUES (?, ?, ?)')
  return async (request) => {
    const url = new URL(request.url)
    if (url.origin !== 'https://plc.test') {
      return Response.json({ error: 'ExternalFetchDisabled' }, { status: 403 })
    }
    const match = /^\/(did:plc:[a-z2-7]{24})(?:\/(data|log|log\/last))?$/.exec(
      decodeURIComponent(url.pathname),
    )
    const missing = () => Response.json({ error: 'NotFound' }, { status: 404 })
    if (!match) return missing()
    const [, did, path] = match
    const log = select.all(did).map((row) => JSON.parse(row.op))
    if (request.method === 'POST' && !path) {
      let operation
      try {
        operation = await request.json()
        await validateOperationLog(did, [...log, operation])
      } catch {
        return Response.json({ error: 'InvalidOperation' }, { status: 400 })
      }
      // Concurrent updates to the same previous revision cannot both win.
      const { changes } = append.run(did, log.length, JSON.stringify(operation))
      if (!changes) return Response.json({ error: 'PrevMismatch' }, { status: 412 })
      return Response.json({})
    }
    if (!log.length || request.method !== 'GET') return missing()
    if (path === 'log') return Response.json(log)
    if (path === 'log/last') return Response.json(log.at(-1))
    const data = opToData(did, log.at(-1))
    if (!data) return missing()
    return Response.json(path === 'data' ? data : formatDidDoc(data))
  }
}

// A mode-0700 local socket keeps invite issuance out of HTTP and avoids
// sending admin credentials to an unrelated process occupying the port.
async function requestInvite(path, probe = false) {
  const socket = connect(path)
  socket.setTimeout(10_000, () => socket.destroy(new Error('Local server timed out')))
  try {
    await once(socket, 'connect')
    if (probe) return
    socket.write('invite')
    let code = ''
    for await (const chunk of socket) code += chunk
    if (!/^[a-z0-9-]+$/i.test(code)) throw new Error('Unable to issue a local invite')
    return code
  } finally {
    socket.destroy()
  }
}

async function inviteSocket(path, issue) {
  if (await check(path, 'isSocket')) {
    try {
      await requestInvite(path, true)
      throw new Error('A local server already owns this port')
    } catch (error) {
      if (error.code !== 'ECONNREFUSED') throw error
      await unlink(path)
    }
  }
  const server = createServer((socket) => {
    socket.on('error', () => {})
    socket.setTimeout(10_000, () => socket.destroy())
    socket.once('data', async (input) => {
      if (input.toString() !== 'invite') return socket.destroy()
      try {
        socket.end(await issue())
      } catch {
        socket.destroy()
      }
    })
  })
  await once(server.listen(path), 'listening')
  return server
}

async function latestMail(root) {
  const tmp = join(root, 'tmp')
  if (!(await check(tmp, 'isDirectory'))) return 'No local messages yet'
  const files = []
  for (const entry of await readdir(tmp, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.eml')) continue
    const path = join(entry.parentPath, entry.name)
    files.push({ path, time: (await lstat(path)).mtimeMs })
  }
  if (!files.length) return 'No local messages yet'
  const { path } = files.sort((a, b) => b.time - a.time)[0]
  const message = await readFile(path, 'utf8')
  const subject = message.match(/^Subject: (.*)$/im)?.[1] ?? ''
  return subject.replace(/[^ -~]/g, '') + '\n' + path
}

async function serve(root, path, port) {
  const { keys, first } = await prepare(root)
  const origin = 'http://localhost:' + port
  let mf, db
  async function issue() {
    const response = await mf.dispatchFetch(origin + '/xrpc/com.atproto.server.createInviteCode', {
      method: 'POST',
      headers: {
        authorization:
          'Basic ' + Buffer.from('admin:' + keys.PDS_ADMIN_PASSWORD).toString('base64'),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ useCount: 1 }),
    })
    if (!response.ok) throw new Error('Unable to issue local invite')
    return (await response.json()).code
  }
  const control = await inviteSocket(path, issue)
  // Miniflare may exit directly from its own signal handler.
  const closeControl = () => control.close()
  process.once('exit', closeControl)
  try {
    db = new DatabaseSync(join(root, 'plc.sqlite'))
    const bindings = testBindings({
      ...keys,
      PDS_PORT: String(port),
      PDS_INVITE_REQUIRED: 'true',
      PDS_ENABLE_DID_DOC_WITH_SESSION: 'true',
      PDS_LOCAL_DIAGNOSTICS: 'false',
      PDS_EMAIL_FROM_ADDRESS: 'accounts@pds.test',
      PDS_MODERATION_EMAIL_ADDRESS: 'moderation@pds.test',
    })
    mf = worker(bindings, {
      host: '127.0.0.1',
      port,
      cf: false,
      logRequests: false,
      resourcePersistencePath: resolve(root, 'state'),
      resourceTmpPath: resolve(root, 'tmp'),
      outboundService: localDirectory(db),
      email: {
        send_email: [
          {
            name: 'EMAIL',
            allowed_sender_addresses: [
              bindings.PDS_EMAIL_FROM_ADDRESS,
              bindings.PDS_MODERATION_EMAIL_ADDRESS,
            ],
          },
        ],
      },
    })
    const address = await mf.ready
    if (address.hostname !== '127.0.0.1' || Number(address.port) !== port) {
      throw new Error('Unable to open the requested loopback address')
    }
    const health = await mf.dispatchFetch(origin + '/xrpc/_health')
    if (!health.ok) throw new Error('Local health check failed')
    await health.text()
    if (first) console.log('One-use invite ' + (await issue()))
    console.log('PDSFlare ready at ' + origin + '/account')
    console.log('Local test accounts only. Private PLC and simulated email.')
    const args = port === 8787 ? '' : ' --port ' + port
    console.log('Another invite    node scripts/dev.mjs invite' + args)
    console.log('Latest email      node scripts/dev.mjs mail' + args)
    await Promise.race(['SIGINT', 'SIGTERM', 'SIGHUP'].map((signal) => once(process, signal)))
  } finally {
    process.off('exit', closeControl)
    control.close()
    await mf?.dispose()
    db?.close()
  }
}

async function main() {
  process.umask(0o077)
  process.chdir(fileURLToPath(new URL('../', import.meta.url)))
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { port: { type: 'string', default: '8787' }, help: { type: 'boolean', short: 'h' } },
  })
  if (values.help) return console.log(usage)
  const port = Number(values.port)
  if (positionals.length > 1 || !/^[1-9]\d{0,4}$/.test(values.port) || port > 65535) {
    throw new Error(usage)
  }
  const root = join('.pdsflare', 'dev', String(port))
  const path = join(root, 'invite.sock')
  if (!positionals.length) return serve(root, path, port)
  if (!['mail', 'invite'].includes(positionals[0])) throw new Error(usage)
  for (const dir of ['.pdsflare', '.pdsflare/dev', root]) {
    if (!(await check(dir, 'isDirectory'))) throw new Error('Start the local server first')
  }
  if (positionals[0] === 'mail') return console.log(await latestMail(root))
  if (!(await check(path, 'isSocket'))) throw new Error('Start the local server first')
  console.log(await requestInvite(path))
}

if (import.meta.main) {
  try {
    await main()
  } catch (error) {
    console.error(error instanceof SyntaxError ? 'Invalid local state' : error.message)
    process.exitCode = 1
  }
}

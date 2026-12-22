import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import EmbeddedPostgres from 'embedded-postgres'

async function portOnLoopback() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

export default async function setup(project) {
  if (process.getuid?.() === 0) throw new Error('Run the network suites as a non-root user')
  const password = randomBytes(32).toString('hex')
  const port = await portOnLoopback()
  const root = await mkdtemp(join(tmpdir(), 'pdsflare-network-'))
  const db = new EmbeddedPostgres({
    databaseDir: join(root, 'data'),
    port,
    user: 'postgres',
    password,
    authMethod: 'scram-sha-256',
    autoRehydrateSymlinks: true,
    createPostgresUser: false,
    persistent: false,
    initdbFlags: ['--locale=C', '--encoding=UTF8'],
    postgresFlags: ['-h', '127.0.0.1', '-c', 'unix_socket_directories=', '-F'],
    onLog() {},
  })
  let started = false
  const cleanup = async () => {
    try {
      // If PostgreSQL loses the ephemeral port race it has already exited.
      // Only wait for an exit event after a successful start.
      if (started) await db.stop()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
  try {
    // initdb receives its generated password in a short-lived file.
    const mask = process.umask(0o077)
    try {
      await db.initialise()
    } finally {
      process.umask(mask)
    }
    await db.start()
    started = true
    project.provide(
      'pgUrl',
      'postgresql://postgres:' + password + '@127.0.0.1:' + port + '/postgres',
    )
    return cleanup
  } catch (error) {
    await cleanup()
    throw error ?? new Error('Unable to start private PostgreSQL fixture')
  }
}

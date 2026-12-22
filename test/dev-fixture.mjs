import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { lstat, mkdir, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)

// Reserve an unused, owner-only profile. Never run a test against the
// developer's default server or remove a directory that already existed.
async function reserve() {
  for (const path of ['.pdsflare', '.pdsflare/dev']) {
    await mkdir(path, { mode: 0o700 }).catch((error) => {
      if (error.code !== 'EEXIST') throw error
    })
    const stat = await lstat(path)
    if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077) {
      throw new Error('Expected a private directory at ' + path)
    }
  }
  for (let i = 0; i < 10; i++) {
    const listener = createServer()
    await once(listener.listen(0, '127.0.0.1'), 'listening')
    const port = listener.address().port
    const root = join('.pdsflare', 'dev', String(port))
    try {
      await mkdir(root, { mode: 0o700 })
      return { port, root }
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    } finally {
      await new Promise((resolve) => listener.close(resolve))
    }
  }
  throw new Error('Unable to reserve a new local profile')
}

export async function localServer() {
  const { root, port } = await reserve()
  const args = ['scripts/dev.mjs', '--port', String(port)]
  let child
  async function stop(signal = 'SIGTERM') {
    if (!child || child.exitCode !== null || child.signalCode) return
    const closed = once(child, 'close')
    child.kill(signal)
    await closed
  }
  const command = async (...values) => {
    const result = await execute(process.execPath, [...args, ...values], { timeout: 12_000 })
    return result.stdout.trim()
  }
  return {
    port,
    root,
    stop,
    command,
    origin: 'http://localhost:' + port,
    async start() {
      await stop()
      child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] })
      return new Promise((resolve, reject) => {
        let stdout = '',
          stderr = ''
        const timer = setTimeout(() => reject(new Error('Local server startup timed out')), 15_000)
        child.stdout.on('data', (chunk) => {
          stdout += chunk
          if (stdout.includes('PDSFlare ready at')) {
            clearTimeout(timer)
            resolve(stdout.match(/One-use invite ([\w-]+)/)?.[1])
          }
        })
        child.stderr.on('data', (chunk) => {
          stderr += chunk
        })
        child.once('error', reject)
        child.once('close', () => {
          clearTimeout(timer)
          reject(new Error('Local server stopped during startup ' + stderr))
        })
      })
    },
    async [Symbol.asyncDispose]() {
      await stop()
      await rm(root, { force: true, recursive: true })
    },
  }
}

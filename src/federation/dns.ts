import { connect } from 'cloudflare:sockets'
import { resolveTxt } from 'node:dns/promises'
import { isIP } from 'node:net'
import { isUnicastIpHostname } from '@atproto-labs/fetch-node'
import * as packet from 'dns-packet'
import { readBackupTxt } from './dns-wire'

// Workers implements primary DNS over HTTPS. Resolver.setServers() is a stub,
// so explicit operator-configured backup nameservers use DNS over TCP (RFC 7766).
const cloudflare = new Set(['1.1.1.1', '1.0.0.1', '2606:4700:4700::1111', '2606:4700:4700::1001'])

export async function backupTxt(name: string, servers: string[], timeout: number) {
  for (const server of servers) {
    try {
      if (cloudflare.has(server)) return await resolveTxt(name)
      const host = isIP(server) === 6 ? `[${server}]` : server
      if (isUnicastIpHostname(host) !== true) continue
      return await query(server, name, timeout)
    } catch {
      // An unavailable backup is not evidence that the handle is unclaimed.
    }
  }
  throw new Error('Backup DNS resolvers unavailable')
}

async function query(server: string, name: string, timeout: number) {
  const id = crypto.getRandomValues(new Uint16Array(1))[0]
  const request = packet.streamEncode({
    type: 'query',
    id,
    flags: packet.RECURSION_DESIRED,
    questions: [{ name, type: 'TXT' }],
  })
  const socket = connect({ hostname: server, port: 53 })
  socket.closed.catch(() => {})
  const timer = setTimeout(() => {
    void socket.close().catch(() => {})
  }, timeout)
  try {
    await socket.opened
    const writer = socket.writable.getWriter()
    try {
      await writer.write(request)
    } finally {
      writer.releaseLock()
    }
    return await readBackupTxt(socket.readable, id, name)
  } finally {
    clearTimeout(timer)
    void socket.close().catch(() => {})
  }
}

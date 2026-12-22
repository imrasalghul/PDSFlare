// Isolated Vitest forks only. The upstream mock PLC, feed generator and
// proxy servers use listen(0) without a bind address. Never expose them.
import { Server, Socket } from 'node:net'
import { setDefaultResultOrder } from 'node:dns'
import { afterAll } from 'vitest'

setDefaultResultOrder('ipv4first')
delete process.env.DB_POSTGRES_URL
delete process.env.DB_POSTGRES_SCHEMA
delete process.env.BSKY_ROLODEX_URL
// dev-env requires the variable at startup. This release's AppView does
// not open a Redis connection. Do not pass through a developer's service.
process.env.REDIS_HOST = '127.0.0.1:0'
const { listen } = Server.prototype
const { connect } = Socket.prototype
Server.prototype.listen = function (...args) {
  const options = args[0]
  if (typeof options === 'number') {
    if (typeof args[1] === 'string') args[1] = '127.0.0.1'
    else args.splice(1, 0, '127.0.0.1')
  } else if (options && typeof options === 'object' && 'port' in options) {
    args[0] = { ...options, host: '127.0.0.1' }
  }
  return listen.apply(this, args)
}
Socket.prototype.connect = function (...args) {
  const [options, host] = Array.isArray(args[0]) ? args[0] : args
  const target = typeof options === 'object' ? options.host : host
  if (typeof target === 'string' && !['localhost', '127.0.0.1', '::1'].includes(target)) {
    throw new Error('Network fixture refused non-loopback connection to ' + target)
  }
  return connect.apply(this, args)
}
afterAll(() => {
  Server.prototype.listen = listen
  Socket.prototype.connect = connect
})

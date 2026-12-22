import { request } from 'node:http'
import { pipeline } from 'node:stream'

// A Node fetch() bridge decodes compressed bodies and converts a connection
// failure to an HTTP response. Relay the original wire stream and propagate
// socket errors so workerd observes both refused and truncated responses.
export function loopback(req, res) {
  const target = /^(?:localhost|127\.0\.0\.1):(\d+)$/.exec(req.headers.host)
  if (!target || !req.url.startsWith('/')) {
    res.destroy()
    return
  }
  const headers = { ...req.headers }
  delete headers['mf-custom-node-service']
  delete headers['cf-worker']
  const client = request(
    {
      hostname: '127.0.0.1',
      port: Number(target[1]),
      path: req.url,
      method: req.method,
      headers,
    },
    (upstream) => {
      upstream.on('error', () => res.destroy())
      // Drain a finite upstream reply even when the downstream disappears
      // before its headers arrive, as the native dispatcher does.
      if (res.destroyed) return upstream.resume()
      res.on('close', () => upstream.resume())
      res.writeHead(upstream.statusCode, upstream.headers)
      res.flushHeaders()
      upstream.pipe(res)
    },
  )
  client.on('error', () => res.destroy())
  pipeline(req, client, () => {})
}

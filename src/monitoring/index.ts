import { timingSafeEqual } from 'node:crypto'
import { runtime } from '../runtime'
import { measure } from './registry'
import { enabled } from './subscriptions'
import routes from '../../docs/routes.json'

export { Metrics } from './metrics'

const known = new Set([
  '/',
  '/robots.txt',
  '/tls-check',
  '/xrpc/_health',
  ...Object.keys(routes).map((nsid) => '/xrpc/' + nsid),
])

function route(path: string) {
  if (known.has(path)) return path
  if (path.startsWith('/xrpc/')) return '/xrpc/:method'
  if (path.startsWith('/oauth/')) return '/oauth/*'
  if (path.startsWith('/.well-known/')) return '/.well-known/*'
  return '*'
}

export async function monitorRequest(request: Request, handle: () => Promise<Response>) {
  const { env } = runtime()
  if (!enabled(env) || env.PDS_MAINTENANCE_MODE) return handle()
  const path = new URL(request.url).pathname
  if (path !== '/_pdsflare/metrics') return measure(route(path), handle)

  const headers = new Headers({
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
  })
  const actual = Buffer.from(request.headers.get('authorization') ?? '')
  const expected = Buffer.from('Bearer ' + env.PDS_METRICS_SECRET)
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    headers.set('www-authenticate', 'Bearer realm="metrics"')
    return new Response(null, { status: 401, headers })
  }
  if (request.method !== 'GET') {
    headers.set('allow', 'GET')
    return new Response(null, { status: 405, headers })
  }
  try {
    const body = await env.METRICS.getByName('pds').scrape()
    headers.set('content-type', 'text/plain; version=0.0.4; charset=utf-8')
    return new Response(body, { headers })
  } catch {
    return new Response(null, { status: 503, headers })
  }
}

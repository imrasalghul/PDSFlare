import { isIP, type LookupFunction } from 'node:net'
import { FetchRequestError, asRequest } from '@atproto-labs/fetch'
import type { DispatcherFetchOptions, UrlCheck } from '@atproto-labs/fetch-node'

// Workers does not expose the resolved address of a fetch connection. Keep the
// upstream check of every DNS answer and use only the public fetch network for
// the connection itself, including same-zone requests. Never pass resolveOverride.
export async function checkDestination(
  url: URL,
  signal: AbortSignal,
  lookup?: LookupFunction,
  checkUrl?: UrlCheck,
) {
  signal.throwIfAborted()
  if (url.username || url.password || !['https:', 'http:'].includes(url.protocol)) {
    throw new TypeError('Invalid upstream URL')
  }
  const canonical = new URL(url)
  if (canonical.hostname.endsWith('.')) canonical.hostname = canonical.hostname.slice(0, -1)
  if (!canonical.hostname || canonical.hostname.endsWith('.')) {
    throw new TypeError('Invalid upstream hostname')
  }
  const reason = checkUrl?.(canonical)
  if (reason) throw new TypeError(`Blocked by URL policy: ${reason}`)
  const host = canonical.hostname.replace(/^\[|\]$/g, '')
  if (!lookup || isIP(host)) return

  await new Promise<void>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    lookup(host, { all: true, family: 0 }, (error) => {
      signal.removeEventListener('abort', abort)
      if (error) reject(error)
      else resolve()
    })
  })
}

const redirectStatuses = new Set([301, 302, 303, 307, 308])

// Replace the Node dispatcher only. The caller retains atproto's explicit
// redirect requirement, access policy, total time budget and body-size cap.
export function createDispatcherFetch({
  fetch: send = globalThis.fetch,
  lookup,
  checkUrl,
}: DispatcherFetchOptions = {}) {
  async function dispatch(input: Request | URL | string, init?: RequestInit) {
    const request = asRequest(input, init)
    if (init && 'dispatcher' in init && init.dispatcher != null) {
      await request.body?.cancel()
      throw new TypeError('fetch failed', {
        cause: new FetchRequestError(request, 500, 'Custom dispatcher not permitted'),
      })
    }

    // Rebuild using only the fields the resolver needs. In particular, do not
    // inherit a Worker request's cf routing overrides or a Host header.
    let url = new URL(request.url)
    const headers = new Headers(request.headers)
    headers.delete('host')
    const { signal, redirect } = request
    let { method, body } = request
    for (let hop = 0; ; hop++) {
      await checkDestination(url, signal, lookup, checkUrl)
      const options = { method, body, headers, signal, redirect: 'manual', duplex: 'half' } as const
      const response = await send.call(globalThis, url, options)
      if (redirect === 'manual' || !redirectStatuses.has(response.status)) return response
      const location = response.headers.get('location')
      if (redirect === 'follow' && location == null) return response
      await response.body?.cancel()
      if (redirect === 'error' || location == null) throw new TypeError('Unexpected redirect')
      if (hop >= 20) throw new TypeError('Too many redirects')

      const next = new URL(location, url)
      if (next.origin !== url.origin) {
        for (const name of ['authorization', 'proxy-authorization', 'cookie', 'dpop']) {
          headers.delete(name)
        }
      }
      if (
        (method === 'POST' && (response.status === 301 || response.status === 302)) ||
        (response.status === 303 && method !== 'GET' && method !== 'HEAD')
      ) {
        method = 'GET'
        body = null
        for (const key of ['type', 'length', 'encoding', 'language', 'location']) {
          headers.delete(`content-${key}`)
        }
      } else if (body) {
        throw new TypeError('Cannot replay a streamed request body')
      }
      url = next
    }
  }
  return Object.defineProperty(dispatch, Symbol.asyncDispose, { value: async () => {} })
}

import { Readable, type Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { checkUnicastPolicy, createUnicastLookup, systemDnsLookup } from '@atproto-labs/fetch-node'
import type { ProxyConfig } from 'pds-upstream/config/config.js'
import type { ProxyLimiter } from 'pds-upstream/proxy-limiter.js'
import { checkDestination } from './dispatcher'

interface DispatchOptions {
  origin: string | URL
  method: 'GET' | 'HEAD' | 'POST'
  path: string
  headers: Record<string, string | string[] | undefined>
  body?: Readable
  highWaterMark?: number
}

type Upstream = {
  statusCode: number
  headers: Record<string, string>
  body: Readable
}

function destination({ origin, path }: DispatchOptions): URL {
  const service = new URL(origin)
  // A request target must never be able to override the DID service origin
  // that the upstream handler selected when signing the service token.
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) {
    throw new TypeError('Invalid proxy request target')
  }
  const url = new URL(path, service)
  if (service.origin !== url.origin) throw new TypeError('Invalid proxy destination')
  return url
}

async function* responseChunks(response: Response, config: ProxyConfig, abort: AbortController) {
  if (!response.body) return
  const reader = response.body.getReader()
  let bytes = 0
  try {
    while (true) {
      const timer =
        config.bodyTimeout > 0
          ? setTimeout(() => abort.abort(new Error('Upstream body timeout')), config.bodyTimeout)
          : undefined
      const chunk = await reader.read().finally(() => clearTimeout(timer))
      if (chunk.done) return
      bytes += chunk.value.byteLength
      if (config.maxResponseSize >= 0 && bytes > config.maxResponseSize) {
        // A wire limit is a transport failure. pipethrough.js separately
        // labels a decoded limit via the upstream decoder's TypeError.
        throw new Error('Upstream response too large')
      }
      yield chunk.value
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

// pipethrough.js retains routing, permissions, token creation, error decoding,
// forwarded headers and the read-after-write overlays. Only its two transport
// entry points need implementing on Workers.
export function buildProxyAgent(config: ProxyConfig, limiter?: ProxyLimiter) {
  const lookup = config.disableSsrfProtection
    ? undefined
    : createUnicastLookup({ lookup: config.useSystemDnsLookup ? systemDnsLookup : undefined })

  async function request(opts: DispatchOptions): Promise<Upstream> {
    const url = destination(opts)
    if (lookup && url.protocol !== 'https:') throw new TypeError('HTTPS required for DID services')
    const headers = new Headers()
    for (const [name, value] of Object.entries(opts.headers)) {
      if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value)
    }
    // The catch-all forwards Accept-Encoding. The buffered route negotiates
    // it in pipethrough.js with the configured preferCompressed policy.
    const body = opts.body
      ? (Readable.toWeb(opts.body) as unknown as ReadableStream<Uint8Array>)
      : undefined
    for (let attempt = 0; ; attempt++) {
      const release = await limiter?.acquire()
      // A client uploading a stream must not hold a concurrency slot.
      if (body) release?.()
      const abort = new AbortController()
      const timer =
        config.headersTimeout > 0
          ? setTimeout(
              () => abort.abort(new Error('Upstream headers timeout')),
              config.headersTimeout,
            )
          : undefined
      let response: Response
      try {
        await checkDestination(url, abort.signal, lookup, lookup && checkUnicastPolicy)
        const options = {
          method: opts.method,
          headers,
          body,
          signal: abort.signal,
          redirect: 'manual',
          // Match undici's raw stream. Cap wire bytes in responseChunks.
          // Native pipethrough separately caps decoded error/overlay bodies.
          encodeResponseBody: 'manual',
          duplex: 'half',
        } as const
        try {
          response = await fetch(url, options)
        } catch (error) {
          // An HTTP status is a successful dispatch. Only transient network
          // failures for idempotent methods are eligible for another attempt.
          if (opts.method === 'POST' || abort.signal.aborted || attempt >= config.maxRetries) {
            throw error
          }
          continue
        }
      } finally {
        clearTimeout(timer)
        if (!body) release?.()
      }

      const responseHeaders = Object.fromEntries(response.headers)
      // A catch-all response starts streaming directly to the caller. Reject
      // known oversize successes before committing its headers. Buffered
      // requests and errors must go through pipethrough's own error mapping.
      if (
        !opts.highWaterMark &&
        response.status < 400 &&
        response.body &&
        config.maxResponseSize >= 0 &&
        Number(responseHeaders['content-length']) > config.maxResponseSize
      ) {
        await response.body.cancel()
        throw new Error('Upstream response too large')
      }
      return {
        headers: responseHeaders,
        statusCode: response.status,
        body: Readable.from(responseChunks(response, config, abort), {
          objectMode: false,
          highWaterMark: opts.highWaterMark,
        }),
      }
    }
  }

  return {
    request,
    async stream(opts: DispatchOptions, factory: (upstream: Upstream) => Writable) {
      const upstream = await request(opts)
      await pipeline(upstream.body, factory(upstream))
    },
    async destroy() {}, // the runtime owns the network connections
  }
}

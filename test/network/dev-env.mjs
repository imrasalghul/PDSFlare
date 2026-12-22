import { randomBytes } from 'node:crypto'
import { json } from 'node:stream/consumers'
import { loopback } from './relay.mjs'
import { expect } from 'vitest'
import { IdResolver } from '@atproto/identity'
import { Client as PlcClient } from '@did-plc/lib'
import { events } from '../../node_modules/@atproto/pds/dist/events.js'
import { fixture } from '../upstream/fixtures.ts'
import { TestPds } from './node_modules/@atproto/dev-env/dist/index.js'
export * from './node_modules/@atproto/dev-env/dist/index.js'

function bindings(opts) {
  const values = {
    PDS_DID_PLC_URL: opts.didPlcUrl,
    PDS_BSKY_APP_VIEW_URL: opts.bskyAppViewUrl,
    PDS_BSKY_APP_VIEW_DID: opts.bskyAppViewDid,
    PDS_BSKY_APP_VIEW_CDN_URL_PATTERN: opts.bskyAppViewCdnUrlPattern,
    PDS_BSKY_APP_VIEW_MAX_REQUESTS_PER_SECOND: opts.bskyAppViewMaxRequestsPerSecond,
    PDS_BSKY_APP_VIEW_MAX_CONCURRENT_REQUESTS: opts.bskyAppViewMaxConcurrentRequests,
    PDS_BSKY_APP_VIEW_MAX_QUEUED_REQUESTS: opts.bskyAppViewMaxQueuedRequests,
    PDS_BSKY_APP_VIEW_MAX_QUEUE_MS: opts.bskyAppViewMaxQueueMs,
    PDS_PROXY_MAX_RESPONSE_SIZE: opts.proxyMaxResponseSize,
    PDS_PROXY_PREFER_COMPRESSED: opts.proxyPreferCompressed,
    PDS_LEXICON_AUTHORITY_DID: opts.lexiconDidAuthority,
    PDS_DISABLE_SSRF_PROTECTION: opts.disableSsrfProtection ?? true,
  }
  return Object.fromEntries(
    Object.entries(values)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, String(value)]),
  )
}

// Keep TestNetwork's real PLC, AppView, Bsync, Ozone and feed generator.
// Swap only the PDS launch and give each network its own Worker and storage.
TestPds.create = async (opts) => {
  const cleanup = new AsyncDisposableStack()
  try {
    const pdsOptions = { bskyAppViewCdnUrlPattern: 'http://cdn.appview.com/%s/%s/%s', ...opts }
    const networkOptions = {
      pds: pdsOptions,
      single: true,
      bindings: bindings(pdsOptions),
      plcClient: new PlcClient(opts.didPlcUrl),
      idResolver: new IdResolver({ plcUrl: opts.didPlcUrl, fetch }),
      outboundService: { node: loopback },
    }
    if (expect.getState().testPath.endsWith('/proxy-oauth-aud.test.ts')) {
      // The upstream suite mounts only proxyHandler, so avoid registering
      // the AppView-specific getFeed handler in front of the catch-all.
      networkOptions.bindings.PDS_BSKY_APP_VIEW_URL = ''
      networkOptions.bindings.PDS_BSKY_APP_VIEW_DID = ''
    }
    if (expect.getState().testPath.endsWith('/appview-limit-metrics.test.ts')) {
      networkOptions.bindings.PDS_METRICS_SECRET = randomBytes(32).toString('hex')
      networkOptions.modules = ['test/network/metrics.mjs']
      networkOptions.outboundService.node = async (req, res) => {
        if (req.headers.host !== 'metrics.fixture.test') return loopback(req, res)
        for (const sample of await json(req)) {
          if (sample.name === 'appview_request_limit_wait_milliseconds') {
            events.appViewRequestGranted({ waitMs: sample.value })
          } else if (sample.name === 'appview_request_limit_rejected_total') {
            events.appViewRequestRejected({ reason: /reason="([^"]+)"/.exec(sample.labels)?.[1] })
          }
        }
        res.writeHead(204).end()
      }
    }
    const pds = await fixture({ networkOptions }, { onCleanup: (fn) => cleanup.defer(fn) })
    const dispose = () => cleanup.disposeAsync()
    return Object.assign(pds, {
      processAll: pds.ctx.backgroundQueue.processAll,
      close: dispose,
      [Symbol.asyncDispose]: dispose,
    })
  } catch (error) {
    await cleanup.disposeAsync()
    throw error
  }
}

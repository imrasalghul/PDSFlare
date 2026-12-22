import { AsyncLocalStorage } from 'node:async_hooks'
import { runtime } from '../runtime'
import { enabled } from './subscriptions'

type Attributes = Record<string, string | boolean>
type Instrument = {
  name: string
  type: 'counter' | 'histogram' | 'gauge'
  description: string
  bounds: number[]
}
type Options = {
  description: string
  unit?: string
  advice?: { explicitBucketBoundaries?: number[] }
}
export type Sample = { name: string; labels: string; value: number; bucket: number }
export const instruments = new Map<string, Instrument>()
const pending = new AsyncLocalStorage<{ samples?: Sample[] }>()

// Positive list of the PDS's low-cardinality instrument attributes. Full
// event records contain DID and client identifiers and never enter this API.
const allowed: Record<string, readonly string[]> = {
  kind: ['global', 'space'],
  type: ['commit', 'sync', 'identity', 'account', 'info'],
  method: ['getRepo', 'listRepoOps'],
  source: ['com.atproto.server.createAccount', 'com.atproto.server.createSession', 'oauth'],
  clientFirstParty: ['true', 'false'],
  deactivated: ['true', 'false'],
  reason: [
    'queue_full',
    'queue_timeout',
    'did-web',
    'tombstoned',
    'rotation-key-not-held',
    'signing-key-not-held',
  ],
  step: ['sweep', 'publish'],
}

export function labels(attributes: Attributes = {}) {
  return Object.keys(attributes)
    .sort()
    .map(
      (key) =>
        key +
        '="' +
        String(attributes[key])
          .replaceAll('\\', '\\\\')
          .replaceAll('"', '\\"')
          .replaceAll('\n', '\\n') +
        '"',
    )
    .join(',')
}

function attributesForEvent(attributes: Attributes) {
  const keep: Attributes = {}
  for (const key of Object.keys(allowed)) {
    const value = String(attributes[key])
    if (allowed[key].includes(value)) keep[key] = value
  }
  const status = String(attributes.status)
  if (/^(?:[1-5][0-9]{2}|timeout|error)$/.test(status)) keep.status = status
  return labels(keep)
}

function register(key: string, type: Instrument['type'], opts: Options) {
  const suffix =
    type === 'counter'
      ? '_total'
      : opts.unit === 'ms'
        ? '_milliseconds'
        : opts.unit === 's'
          ? '_seconds'
          : ''
  const name = key.replaceAll('.', '_') + suffix
  const instrument = {
    name,
    type,
    description: opts.description,
    bounds: opts.advice?.explicitBucketBoundaries ?? [],
  }
  instruments.set(name, instrument)
  return instrument
}

function submit(samples: Sample[]) {
  const current = runtime()
  current.waitUntil(
    current.env.METRICS.getByName('pds')
      .observe(samples)
      .catch(() => {
        console.warn('PDS metrics batch could not be recorded')
      }),
  )
}

function record(instrument: Instrument, value: number, attributes: Attributes = {}) {
  // Metrics are best effort, including background tasks after the HTTP
  // response has been handed to the runtime. Never fail an upstream operation.
  try {
    if (!enabled(runtime().env) || !Number.isFinite(value) || value < 0) return
    const { name, bounds } = instrument
    const position = bounds.findIndex((bound) => value <= bound)
    const sample = {
      name,
      value,
      labels: attributesForEvent(attributes),
      bucket: position < 0 ? bounds.length : position,
    }
    const samples = pending.getStore()?.samples
    if (samples) samples.push(sample)
    else submit([sample])
  } catch {
    // No request context exists during static initialization or shutdown.
  }
}

// EventReporter still owns names, units, descriptions and AppView buckets.
export const meter = {
  createCounter(key: string, options: Options) {
    const metric = register(key, 'counter', options)
    return { add: (value: number, attributes?: Attributes) => record(metric, value, attributes) }
  },
  createUpDownCounter(key: string, options: Options) {
    register(key, 'gauge', options)
    // The exact live subscriber count comes from the sequencer at scrape time.
    return { add() {} }
  },
  createHistogram(key: string, options: Options) {
    const metric = register(key, 'histogram', options)
    return { record: (value: number, attributes?: Attributes) => record(metric, value, attributes) }
  },
}

register('pdsflare.database.bytes', 'gauge', {
  description: 'SQLite storage used by each shared PDS database in bytes',
})
register('pdsflare.delivery.retries', 'counter', {
  description: 'Rescheduled actor deliveries after an error',
})

const http = register('http.server.request.duration', 'histogram', {
  description: 'Elapsed time from Worker dispatch through response headers',
  unit: 's',
  advice: {
    explicitBucketBoundaries: [
      0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10,
    ],
  },
})

export function measure(route: string, handle: () => Promise<Response>) {
  return pending.run({ samples: [] }, async () => {
    const batch = pending.getStore()!
    const start = performance.now()
    let status = 500
    try {
      const response = await handle()
      status = response.status
      return response
    } finally {
      const seconds = Math.max(0, performance.now() - start) / 1000
      const position = http.bounds.findIndex((bound) => seconds <= bound)
      const samples = batch.samples!
      batch.samples = undefined
      samples.push({
        name: http.name,
        labels: labels({ http_route: route, http_response_status_code: String(status) }),
        value: seconds,
        bucket: position < 0 ? http.bounds.length : position,
      })
      try {
        submit(samples)
      } catch {
        console.warn('PDS metrics namespace unavailable')
      }
    }
  })
}

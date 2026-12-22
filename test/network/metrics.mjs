// Forward only samples actually recorded by the Worker to the suite's
// Node event spies. Await the metrics flush before their synchronous check.
import app, { Metrics as WorkerMetrics } from '../upstream/mail-binding.mjs'
export * from '../upstream/mail-binding.mjs'
export class Metrics extends WorkerMetrics {
  async observe(samples) {
    await super.observe(samples)
    const events = samples.filter(({ name }) => name.startsWith('appview_request_limit_'))
    if (events.length)
      await fetch('https://metrics.fixture.test/', { method: 'POST', body: JSON.stringify(events) })
  }
}

export default {
  ...app,
  async fetch(request, env, ctx) {
    const pending = []
    const res = await app.fetch(request, env, {
      exports: ctx.exports,
      waitUntil(p) {
        pending.push(p)
        ctx.waitUntil(p)
      },
    })
    // These fixtures return {} or a short XRPC error. Consume it first:
    // the Worker streams fixed-length replies through waitUntil, which
    // cannot finish until the downstream reader has consumed the bytes.
    const body = res.body ? await res.arrayBuffer() : null
    await Promise.all(pending)
    return new Response(body, { status: res.status, headers: res.headers, encodeBody: 'manual' })
  },
}

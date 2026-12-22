// Record only protocol names and response statuses. Never persist request
// headers, tokens, query strings, request bodies, cookies or responses.
import { channel } from 'node:diagnostics_channel'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'

export function observe(mf, options) {
  const folder = process.env.PDSFLARE_COVERAGE_DIR
  if (!folder) return mf
  const file = join(folder, process.pid + '.ndjson')
  const known = new Set()
  const record = (path, status) => {
    const route = path.split('?')[0]
    if (
      !/^\/xrpc\/[a-zA-Z0-9_.]+$/.test(route) &&
      !/^\/@atproto\/oauth-provider\/~api\/[a-zA-Z0-9_/-]+$/.test(route)
    )
      return
    const item = JSON.stringify([route, status])
    if (known.has(item)) return
    known.add(item)
    appendFileSync(file, item + '\n')
  }
  const dispatch = mf.dispatchFetch.bind(mf)
  mf.dispatchFetch = async (input, init) => {
    const r = await dispatch(input, init)
    record(new URL(input.url ?? input).pathname, r.status)
    return r
  }
  // The upstream SDK connects to the direct workerd socket instead of the
  // Miniflare dispatcher. Match only this particular Worker's listener.
  const port = options.unsafeDirectSockets?.[0]?.port
  if (port) {
    const events = channel('undici:request:headers')
    const onResponse = ({ request, response }) => {
      if (String(request.origin) === 'http://localhost:' + port)
        record(request.path, response.statusCode)
    }
    events.subscribe(onResponse)
    const dispose = mf.dispose.bind(mf)
    mf.dispose = () => {
      events.unsubscribe(onResponse)
      return dispose()
    }
  }
  return mf
}

// Instrument the local bundle in memory. No SQL text, parameter values,
// counters or diagnostic endpoint are added to the deployed Worker.
import { readFile } from 'node:fs/promises'
import { worker, testBindings } from './worker.mjs'
import { ok, plcFixture, rpc, signup } from './client.mjs'

function profile(Database) {
  const query = Database.prototype.query
  const byActor = new WeakMap()
  Database.prototype.query = function (statements, ...rest) {
    const metrics = byActor.get(this) || { calls: 0, statements: 0, blobBytes: 0, maxBatch: 0 }
    if (statements[0]?.sql === 'test:profile') {
      byActor.delete(this)
      return metrics
    }
    metrics.calls++
    metrics.statements += statements.length
    metrics.maxBatch = Math.max(metrics.maxBatch, statements.length)
    for (const stmt of statements) {
      for (const arg of stmt.args) if (arg instanceof Uint8Array) metrics.blobBytes += arg.length
    }
    byActor.set(this, metrics)
    return query.call(this, statements, ...rest)
  }
}

// Statement counts refer to submitted Kysely queries, before the DO
// splits large INSERTs at 100 bindings. blobBytes measures SQL arguments,
// excluding event payloads and SQL results returned to the Worker.
export async function profileWrites({ fill = 0, bytes = 0, upload = false } = {}) {
  const contents = await readFile('dist/worker.mjs', 'utf8')
  const symbol = /([A-Za-z0-9_$]+) as PdsDatabase\b/.exec(contents)?.[1] ?? 'PdsDatabase'
  // Generating a large synthetic repository in one minute would exhaust
  // the test actor's normal write allowance.
  const bindings = testBindings(fill > 5 ? { PDS_RATE_LIMITS_ENABLED: 'false' } : {})
  const mf = worker(bindings, {
    outboundService: plcFixture().outboundService,
    scriptPath: undefined,
    script: contents + '\n;(' + profile.toString() + ')(' + symbol + ')',
  })
  try {
    const { did, accessJwt: token } = await signup(mf, bindings)
    const db = (await mf.getDurableObjectNamespace('DB')).getByName('actor:' + did)
    const metrics = () => db.query([{ sql: 'test:profile', args: [] }])
    const collection = 'com.example.probe'
    const padding = 'x'.repeat(bytes)
    const blob = upload
      ? (
          await ok(
            rpc(mf, 'com.atproto.repo.uploadBlob', {
              token,
              body: Buffer.from('shared test blob'),
            }),
          )
        ).blob
      : undefined
    // Interleave older keys to measure the cost of cold MST paths.
    for (let batch = 0; batch < fill; batch++) {
      const writes = Array.from({ length: 200 }, (_, i) => ({
        $type: 'com.atproto.repo.applyWrites#create',
        collection,
        rkey: 'id' + i + '-prior' + batch,
        value: { $type: collection, text: 'prior' + batch + '-' + i },
      }))
      await ok(
        rpc(mf, 'com.atproto.repo.applyWrites', {
          token,
          body: { repo: did, validate: false, writes },
        }),
      )
    }
    const results = []
    await metrics()
    for (const action of ['create', 'update', 'delete']) {
      const writes = Array.from({ length: 200 }, (_, i) => ({
        $type: 'com.atproto.repo.applyWrites#' + action,
        collection,
        rkey: 'id' + i,
        ...(action === 'delete'
          ? {}
          : { value: { $type: collection, text: action + i + padding, blob } }),
      }))
      const started = performance.now()
      await ok(
        rpc(mf, 'com.atproto.repo.applyWrites', {
          token,
          body: { repo: did, validate: false, writes },
        }),
      )
      results.push({
        action,
        elapsedMs: Math.round(performance.now() - started),
        ...(await metrics()),
      })
    }
    return results
  } finally {
    await mf.dispose()
  }
}

if (import.meta.main) {
  const results = await profileWrites({
    fill: Number(process.env.PDS_WRITES_TEST_FILL_BATCHES || 0),
    bytes: Number(process.env.PDS_WRITES_TEST_RECORD_BYTES || 0),
    upload: !!process.env.PDS_WRITES_TEST_BLOB,
  })
  for (const result of results) console.log(JSON.stringify(result))
}

// Test entrypoint only. The native fixture can await backgroundQueue.processAll()
// before reading delivery counts. Track the corresponding waitUntil calls made
// by the unmodified Worker instead of sleeping or changing response timing.
import app, { Jobs as WorkerJobs } from '../../dist/worker.mjs'
export * from '../../dist/worker.mjs'

// Durable notices now leave the request queue before delivery. Observe the
// real alarm through completion, including any registration cleanup after a
// rejected expiry notice. Do not invoke the alarm or advance future retries.
export class Jobs extends WorkerJobs {
  #turn = Promise.withResolvers()
  #running = false
  #failure

  async alarm() {
    this.#running = true
    try {
      return await super.alarm()
    } catch (error) {
      this.#failure = error
      throw error
    } finally {
      this.#running = false
      this.#turn.resolve()
      this.#turn = Promise.withResolvers()
    }
  }

  async drainNotices(retries = false) {
    // The pinned retry fixture explicitly sets retryAt=0. processAll() only
    // awaits first attempts, including those currently being delivered.
    const sql = retries
      ? 'SELECT 1 FROM space_notification_retry WHERE retryAt=0 UNION ALL SELECT 1 FROM space_syncer_notification_retry WHERE retryAt=0 LIMIT 1'
      : 'SELECT 1 FROM space_syncer_notification_retry WHERE attempts=0 LIMIT 1'
    let timer
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out draining Worker notifications')), 15_000)
    })
    try {
      for (;;) {
        const turn = this.#turn
        const rows = await Promise.race([
          this.env.DB.getByName('directory').query([{ sql, args: [] }]),
          timeout,
        ])
        if (this.#failure) throw this.#failure
        if (rows.error) throw new Error(rows.error)
        // If the alarm ended while reading the directory its results may
        // already be stale. Query again before deciding which turn to await.
        if (turn !== this.#turn) continue
        if (!rows.rows.length && !this.#running) return
        await Promise.race([turn.promise, timeout])
      }
    } finally {
      clearTimeout(timer)
    }
  }
}

const tasks = new Set()
export default {
  ...app,
  async fetch(request, env, ctx) {
    if (request.url === 'http://drain.fixture.test/') {
      while (tasks.size) await Promise.allSettled(tasks)
      return new Response(null, { status: 204 })
    }
    return app.fetch(request, env, {
      exports: ctx.exports,
      waitUntil(task) {
        tasks.add(task)
        ctx.waitUntil(Promise.resolve(task).finally(() => tasks.delete(task)))
      },
    })
  },
}

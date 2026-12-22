import { runtime } from './runtime'
export class BackgroundQueue<T> {
  private ctl = new AbortController()
  private pending = new Set<Promise<void>>()
  constructor(private context: T) {}
  get signal() {
    return this.ctl.signal
  }
  get destroyed() {
    return this.signal.aborted
  }
  add(task: (ctx: T, signal: AbortSignal) => Promise<void>) {
    if (this.destroyed) return
    const job = Promise.resolve()
      .then(() => task(this.context, this.signal))
      .catch((err) => console.error('PDS background job failed', err?.name))
      .finally(() => this.pending.delete(job))
    this.pending.add(job)
    runtime().waitUntil(job)
  }
  async processAll() {
    while (this.pending.size) await Promise.all(this.pending)
  }
  async destroy() {
    this.ctl.abort()
    await this.processAll()
  }
}

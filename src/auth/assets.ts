import { Readable } from 'node:stream'
import { runtime } from '../runtime'

// The provider calls stream() even for HEAD. Defer fetching until the first
// read so HEAD and conditional requests never pull the asset into the isolate.
export function openAsset(filename: string): Readable {
  const assets = runtime().env.ASSETS
  async function* read() {
    const response = await assets.fetch(`https://assets.invalid/${encodeURIComponent(filename)}`)
    if (response.status !== 200 || !response.body) {
      throw new Error(`Missing OAuth UI asset ${filename}`)
    }
    yield* response.body
  }
  return Readable.from(read(), { objectMode: false })
}

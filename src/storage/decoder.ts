import { type IncomingMessage } from 'node:http'
import { PassThrough, pipeline, type Transform } from 'node:stream'

// The Workers Node HTTP bridge ties the request stream to the response.
// A decoder failure must stop downstream consumers without destroying
// the bridge before XRPC can return its error (e.g. PayloadTooLarge).
export function decodePayload(req: IncomingMessage, transforms: Transform[]) {
  const input = new PassThrough()
  const fail = (err: Error) => {
    input.destroy(err)
  }
  const closed = () => {
    if (!req.readableEnded) input.destroy(new Error('Upload disconnected'))
  }
  req.once('error', fail)
  req.once('close', closed)
  const output = pipeline([input, ...transforms], () => {
    req.off('error', fail)
    req.off('close', closed)
    if (!req.readableEnded && !req.destroyed) {
      req.unpipe(input)
      req.resume()
    }
  })
  req.pipe(input)
  return output
}

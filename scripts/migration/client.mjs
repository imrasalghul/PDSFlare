import { createHmac, randomBytes } from 'node:crypto'
import { encode, decode } from '@atproto/lex-cbor'

// Authentication is separate from XRPC admin and the production signing keys.
// Refuse redirects, accidental cleartext outside loopback, and URLs with auth.
export async function connect(origin, env, mode, dispatch = fetch) {
  const url = new URL(origin)
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    )
  )
    throw new Error('Expected HTTPS origin or loopback URL')
  const secret = env.PDS_MAINTENANCE_SECRET
  if (
    !/^[a-f0-9]{64}$/.test(secret) ||
    !env.PDS_HOSTNAME ||
    !env.PDS_JWT_SECRET ||
    !(env.PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX || env.PDS_PLC_ROTATION_KEY_KMS_KEY_ID)
  )
    throw new Error('Set the maintenance secret and original hostname, JWT and PLC settings')
  const send = async (op, fields = {}) => {
    const response = await dispatch(url.origin + '/_pdsflare/migration', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/cbor' },
      redirect: 'error',
      body: encode({ op, ...fields }),
    })
    if (response.status !== 200) {
      await response.body?.cancel()
      throw new Error('Maintenance ' + op + ' failed (HTTP ' + response.status + ')')
    }
    if (op === 'get') return response.body
    if (response.headers.get('content-type') !== 'application/cbor')
      throw new Error('Unexpected maintenance response')
    return decode(new Uint8Array(await response.arrayBuffer()))
  }
  const challenge = randomBytes(32).toString('hex')
  const auth = await send('identity', { challenge })
  const expected = createHmac('sha256', secret)
    .update(
      JSON.stringify([
        challenge,
        env.PDS_HOSTNAME,
        env.PDS_JWT_SECRET,
        env.PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX ?? env.PDS_PLC_ROTATION_KEY_KMS_KEY_ID,
        env.PDS_DPOP_SECRET ?? null,
      ]),
    )
    .digest('hex')
  if (auth.mode !== mode || auth.proof !== expected)
    throw new Error('Destination mode, hostname, JWT, PLC or DPoP settings differ from source')
  return send
}

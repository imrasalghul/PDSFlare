import { createPublicKey, type JsonWebKey as NodeJwk } from 'node:crypto'
import { secp256k1 } from '@noble/curves/secp256k1'

// Workers' node:crypto does not import secp256k1. Keep these public keys as
// JWKs, which jose accepts directly and checks against the JWT algorithm.
function point(key: NodeJwk) {
  if (key.kty !== 'EC' || key.crv !== 'secp256k1' || 'd' in key) {
    throw new TypeError('Expected a public secp256k1 key')
  }
  const coordinate = (value: string | undefined) => {
    if (!value || !/^[A-Za-z0-9_-]{43}$/.test(value)) {
      throw new TypeError('Invalid secp256k1 coordinate')
    }
    return Buffer.from(value, 'base64url')
  }
  return Buffer.concat([Buffer.of(4), coordinate(key.x), coordinate(key.y)])
}

export function importPublicKey(input: { format: 'jwk'; key: NodeJwk }) {
  const { key } = input
  if (key.kty !== 'EC' || key.crv !== 'secp256k1') return createPublicKey(input)
  secp256k1.Point.fromHex(point(key))
  // EmbeddedJWK checks the KeyObject type. Keep it out of the exported JWK.
  return Object.defineProperty({ ...key }, 'type', { value: 'public' })
}

export function verifyES256K(key: NodeJwk, signature: Uint8Array, data: Uint8Array) {
  // Node's JOSE implementation accepts both S encodings and requires P1363.
  return secp256k1.verify(signature, data, point(key), {
    prehash: true,
    format: 'compact',
    lowS: false,
  })
}

// workerd's Node verify() does not apply the RSA-PSS padding options. Use
// Web Crypto with the exact hash and salt length specified by JOSE.
export async function verifyPSS(
  alg: 'PS256' | 'PS384' | 'PS512',
  jwk: JsonWebKey,
  signature: Uint8Array<ArrayBuffer>,
  data: Uint8Array<ArrayBuffer>,
) {
  const bits = Number(alg.slice(2))
  const key = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'RSA-PSS', hash: `SHA-${bits}` },
    false,
    ['verify'],
  )
  return crypto.subtle.verify({ name: 'RSA-PSS', saltLength: bits / 8 }, key, signature, data)
}

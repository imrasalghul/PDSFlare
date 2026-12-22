import { formatDidDoc, didForCreateOp, assureValidSig } from '@did-plc/lib'
import assert from 'node:assert/strict'

export function plcFixture() {
  const docs = new Map()
  const outboundService = async (req) => {
    const url = new URL(req.url)
    if (url.origin !== 'https://plc.test')
      throw new Error('Unexpected outbound request ' + url.origin)
    const [, id, ...parts] = url.pathname.split('/')
    const did = decodeURIComponent(id)
    if (req.method === 'POST') {
      const op = await req.json()
      const previous = docs.get(did)
      if (op.prev === null) {
        assert.equal(did, await didForCreateOp(op))
        assert(!previous)
      }
      await assureValidSig(previous?.rotationKeys ?? op.rotationKeys, op)
      if (op.type === 'plc_tombstone') docs.delete(did)
      else docs.set(did, op)
      return Response.json({})
    }
    const op = docs.get(did)
    if (!op) return Response.json({ error: 'NotFound' }, { status: 404 })
    if (parts.join('/') === 'log/last') return Response.json(op)
    if (parts.join('/') === 'data') return Response.json({ did, ...op })
    return Response.json(formatDidDoc({ did, ...op }))
  }
  return { docs, outboundService }
}

export function rpc(mf, nsid, { body, token, admin, params, headers = {}, method } = {}) {
  const url = new URL('/xrpc/' + nsid, 'http://localhost:8787')
  for (const [k, v] of Object.entries(params ?? {}))
    for (const x of [].concat(v)) url.searchParams.append(k, x)
  const raw = body instanceof Uint8Array
  return mf.dispatchFetch(url.href, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: {
      ...(body === undefined
        ? {}
        : { 'content-type': raw ? 'application/octet-stream' : 'application/json' }),
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(admin
        ? { authorization: 'Basic ' + Buffer.from('admin:' + admin).toString('base64') }
        : {}),
      ...headers,
    },
    body: raw ? body : JSON.stringify(body),
  })
}
export async function ok(response) {
  const res = await response
  const text = await res.text()
  assert.equal(res.status, 200, res.status === 200 ? '' : text)
  return text && JSON.parse(text)
}
export async function signup(
  mf,
  bindings,
  handle = 'alice.test',
  password = 'secret-for-ephemeral-tests',
) {
  const { code } = await ok(
    rpc(mf, 'com.atproto.server.createInviteCode', {
      admin: bindings.PDS_ADMIN_PASSWORD,
      body: { useCount: 1 },
    }),
  )
  return ok(
    rpc(mf, 'com.atproto.server.createAccount', {
      body: { inviteCode: code, handle, email: handle + '@example.com', password },
    }),
  )
}

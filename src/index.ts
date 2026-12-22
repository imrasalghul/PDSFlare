import { monitorRequest } from './monitoring'
export { Metrics } from './monitoring'
import { createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import { handleAsNodeRequest } from 'cloudflare:node'
import { PDS, readEnv, type ServerEnvironment } from '@atproto/pds'
import type { AtIdentifierString } from '@atproto/syntax'
import { startJobs, ensureJobs } from './jobs'
export { Jobs } from './jobs'
import { operate } from './ops'
import { authorized, transfer } from './migration'
import { withRuntime, withNamespaces } from './runtime'

export { PdsDatabase } from './database'
export { Federation } from './federation/state'
export { AuthState } from './auth/replay'

const port = 8788
const subscription = '/xrpc/com.atproto.sync.subscribeRepos'

export function configuration(env: Env): ServerEnvironment {
  const settings = readEnv()
  const unsafe = ['1', 'true'].includes(env.PDS_UNSAFE_DISABLE_INVITE_CODES ?? '')
  if (unsafe && settings.inviteRequired === true)
    throw new Error('Conflicting invite configuration')
  const disabled = unsafe || settings.inviteRequired === false
  if (disabled) {
    console.warn('WARNING: INVITE CODES ARE DISABLED ON THIS PDS (UNSAFE). Anyone can register.')
    if (settings.hostname !== 'localhost' || !settings.devMode)
      throw new Error('Invite codes are required on public deployments')
  }
  if (!/^[a-f\d]{64}$/i.test(env.PDS_KEY_ENCRYPTION_SECRET))
    throw new Error('PDS_KEY_ENCRYPTION_SECRET must be a 32-byte hex secret')
  if (!settings.hostname) throw new Error('Set PDS_HOSTNAME to the canonical hostname')
  return {
    ...settings,
    // Match the published container's zero-jitter default. This only affects
    // the initial schedule. A saved start time remains authoritative.
    spacesMigrationJitterWindowMs: settings.spacesMigrationJitterWindowMs ?? 0,
    dpopSecret:
      settings.dpopSecret ??
      createHmac('sha256', Buffer.from(env.PDS_KEY_ENCRYPTION_SECRET, 'hex'))
        .update('pdsflare/dpop/v1')
        .digest('hex'),
    inviteRequired: !disabled,
    version: settings.version || '0.4.7003',
    blobUploadLimit: settings.blobUploadLimit ?? 314572800,
    rateLimitsEnabled: settings.rateLimitsEnabled ?? true,
    accountDbLocation: 'directory',
    didCacheDbLocation: 'cache',
    sequencerDbLocation: 'sequencer',
    // These logical locations select the R2 and actor adapters. No local disk
    // storage or user-provided host paths reach the deployed Worker.
    actorStoreDirectory: 'actors',
    blobstoreDiskLocation: settings.blobstoreS3Bucket ? undefined : 'blocks',
    redisScratchAddress: undefined,
    redisScratchPassword: undefined,
  }
}

class StorageUnavailable extends Error {}
async function createPds(env: Env) {
  const directory = env.DB.getByName('directory')
  if (!(await directory.available().catch(() => false))) throw new StorageUnavailable()
  const pds = await PDS.fromEnv(configuration(env))
  if (!env.PDS_MAINTENANCE_MODE) startJobs(pds.ctx)
  pds.app.set('trust proxy', 1)
  pds.app.get('/tls-check', async (req, res) => {
    try {
      const domain = req.query.domain
      if (!domain || typeof domain !== 'string')
        return res
          .status(400)
          .json({ error: 'InvalidRequest', message: 'bad or missing domain query param' })
      if (domain === pds.ctx.cfg.service.hostname) return res.json({ success: true })
      if (!pds.ctx.cfg.identity.serviceHandleDomains.some((d) => domain.endsWith(d))) {
        return res
          .status(400)
          .json({ error: 'InvalidRequest', message: 'handles are not provided on this domain' })
      }
      const account = await pds.ctx.accountManager.getAccount(domain as AtIdentifierString)
      if (!account)
        return res
          .status(404)
          .json({ error: 'NotFound', message: 'handle not found for this domain' })
      return res.json({ success: true })
    } catch {
      return res
        .status(500)
        .json({ error: 'InternalServerError', message: 'Internal Server Error' })
    }
  })
  // Use the Workers Node HTTP bridge directly. PDS.start() would launch the
  // host's background polling loops and the Node WebSocket server.
  createServer(pds.app).listen(port)
  return pds
}
let instance: Promise<PDS> | undefined
function server(env: Env) {
  return (instance ??= createPds(env).catch((e) => {
    instance = undefined
    throw e
  }))
}

export default {
  fetch(request, env, ctx) {
    env = withNamespaces(env, ctx.exports)
    return withRuntime(env, ctx, () =>
      monitorRequest(request, async () => {
        const url = new URL(request.url)
        if (env.PDS_MAINTENANCE_MODE) {
          if (!authorized(request, env))
            return new Response('Maintenance', {
              status: 503,
              headers: { 'cache-control': 'no-store' },
            })
          try {
            if (env.PDS_MAINTENANCE_MODE === 'ops' && url.pathname === '/_pdsflare/ops')
              return await operate(request, await server(env))
            if (
              url.pathname === '/_pdsflare/migration' &&
              ['import', 'backup'].includes(env.PDS_MAINTENANCE_MODE)
            )
              return await transfer(request, env)
            return new Response(null, { status: 404 })
          } catch (err) {
            if (env.PDS_LOCAL_DIAGNOSTICS === 'true' && err instanceof Error)
              console.error(err.message)
            return new Response('Maintenance request failed', {
              status: 409,
              headers: { 'cache-control': 'no-store' },
            })
          }
        }
        if (url.pathname.startsWith('/_pdsflare/')) return new Response(null, { status: 404 })
        try {
          await server(env)
        } catch (error) {
          if (!(error instanceof StorageUnavailable)) throw error
          if (url.pathname === '/xrpc/_health')
            return Response.json(
              { version: env.PDS_VERSION || '0.4.7003', error: 'Service Unavailable' },
              { status: 503, headers: { 'cache-control': 'no-store' } },
            )
          return new Response('PDS storage unavailable', {
            status: 503,
            headers: { 'cache-control': 'no-store' },
          })
        }
        if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
          if (request.method !== 'GET' || url.pathname !== subscription)
            return new Response(null, { status: 404 })
          return env.DB.getByName('sequencer').fetch(request)
        }
        const headers = new Headers(request.headers)
        // Only use the client IP supplied by Cloudflare, never a chain that
        // could have originated with the caller.
        headers.set('x-forwarded-for', request.headers.get('CF-Connecting-IP') ?? '127.0.0.1')
        headers.set('x-forwarded-proto', url.protocol.slice(0, -1))
        headers.set('x-forwarded-port', '0')
        headers.delete('x-forwarded-host')
        // Preserve the client's actual negotiation. Edge requests otherwise
        // advertise Cloudflare's own supported content codings to the origin.
        const accepted = request.cf?.clientAcceptEncoding
        if (typeof accepted === 'string') headers.set('accept-encoding', accepted)
        const result = await handleAsNodeRequest(port, new Request(request, { headers }), env, ctx)
        // Express already applied its 1 KiB threshold and selected compression.
        // Avoid a second encoding pass through the Workers Response bridge.
        const out = new Headers(result.headers)
        const length = out.get('content-length')
        if (
          length &&
          Number(length) < 1024 &&
          !out.has('content-encoding') &&
          !out.get('cache-control')?.includes('no-transform')
        ) {
          out.append('cache-control', 'no-transform')
        }
        let body = result.body
        // Workers derives Content-Length from the body, ignoring a manually
        // supplied header. Keep Express's known lengths (including small JSON
        // and error replies) without buffering the body or changing encodings.
        if (
          body &&
          request.method !== 'HEAD' &&
          length &&
          /^\d+$/.test(length) &&
          Number.isSafeInteger(Number(length))
        ) {
          const stream = new FixedLengthStream(Number(length))
          ctx.waitUntil(body.pipeTo(stream.writable).catch(() => {}))
          body = stream.readable
        }
        return new Response(body, {
          status: result.status,
          statusText: result.statusText,
          headers: out,
          encodeBody: 'manual',
        })
      }),
    )
  },
  scheduled(_, env, ctx) {
    env = withNamespaces(env, ctx.exports)
    return withRuntime(env, ctx, async () => {
      if (env.PDS_MAINTENANCE_MODE) return
      if (await env.DB.getByName('directory').available()) await ensureJobs(env)
    })
  },
} satisfies ExportedHandler<Env>

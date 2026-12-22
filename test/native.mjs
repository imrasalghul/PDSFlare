// Real native server with disposable databases and a loopback PLC directory.
// It shares the pinned package version and no Worker adapters.
import { createServer } from 'node:http'
import { once } from 'node:events'
import { join } from 'node:path'
import { PDS } from '@atproto/pds'
import { default as register } from '../node_modules/@atproto/pds/dist/api/index.js'

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + server.address().port
}

export async function native(dir, b, plc, overrides = {}, NativePDS = PDS) {
  const proxy = createServer(async (req, res) => {
    try {
      const body = req.method === 'POST' ? [] : undefined
      if (body) for await (const part of req) body.push(part)
      const resp = await plc.outboundService(
        new Request('https://plc.test' + req.url, {
          method: req.method,
          body: body && Buffer.concat(body),
          headers: req.headers,
        }),
      )
      res.writeHead(resp.status, Object.fromEntries(resp.headers))
      res.end(Buffer.from(await resp.arrayBuffer()))
    } catch (err) {
      console.error(err.message)
      res.writeHead(500).end()
    }
  })
  let pds, server
  const dispose = async () => {
    for (const s of [server, proxy])
      if (s?.listening) {
        s.closeAllConnections()
        await new Promise((resolve) => s.close(resolve))
      }
    if (pds) {
      await pds.destroy()
      await pds.ctx.sequencer.db.close()
    }
  }
  try {
    const didPlcUrl = (await listen(proxy)).replace('127.0.0.1', 'localhost')
    pds = await NativePDS.fromEnv({
      hostname: 'localhost',
      port: 8787,
      devMode: true,
      version: NativePDS === PDS ? '0.4.7003' : '0.4.7001',
      inviteRequired: true,
      blobUploadLimit: 314572800,
      rateLimitsEnabled: true,
      spacesMigrationJitterWindowMs: 0,
      didPlcUrl,
      dataDirectory: dir,
      blobstoreDiskLocation: join(dir, 'blocks'),
      jwtSecret: b.PDS_JWT_SECRET,
      adminPassword: b.PDS_ADMIN_PASSWORD,
      plcRotationKeyK256PrivateKeyHex: b.PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX,
      ...overrides,
    })
    await pds.ctx.sequencer.start()
    server = createServer(pds.app)
    const base = await listen(server)
    const routes = []
    register({ add: (d) => routes.push(d) }, pds.ctx)
    return {
      pds,
      routes,
      dispose,
      dispatchFetch(url, init) {
        const u = new URL(url)
        return fetch(base + u.pathname + u.search, { redirect: 'manual', ...init })
      },
    }
  } catch (err) {
    await dispose()
    throw err
  }
}

import { AsyncLocalStorage } from 'node:async_hooks'
import { createSecretKey, randomBytes } from 'node:crypto'
import { resolve } from 'node:path'
import { IdResolver } from '@atproto/identity'
import { test, vi } from 'vitest'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { AtpAgent } from '@atproto/api'
import { Client } from '@atproto/lex-client'
import { SpaceRef } from '@atproto/syntax'
import { Secp256k1Keypair } from '@atproto/crypto'
import { Database } from 'pds-upstream/db/db.js'
import { Sequencer } from 'pds-upstream/sequencer/sequencer.js'
import { AccountManager } from 'pds-upstream/account-manager/account-manager.js'
import { envToCfg } from 'pds-upstream/config/config.js'
import { SeedClient, EXAMPLE_LABELER, ADMIN_PASSWORD, JWT_SECRET } from './dev-env'
import { worker, testBindings } from '../worker.mjs'
import { plcFixture } from '../client.mjs'
import { ActorStore } from '../../src/storage/actor-store'
import { R2BlobStore } from '../../src/storage/blobs'
import { openSql, withinTransaction } from '../../src/driver'
import { oauthFixture } from './oauth'
import { mailFixture } from './mail'

// Upstream fixtures access backing services directly to inspect writes and
// set up accounts. Delegate that access to the same local DO and R2 bindings.
// The Worker itself is the unmodified production bundle.
let env
const local = new AsyncLocalStorage()
vi.mock('../../src/runtime', () => ({
  runtime: () => ({ env: local.getStore() ?? env, waitUntil: (task) => task.catch(console.error) }),
}))
Database.sqlite = (name) => {
  const db = new Database(openSql(name))
  const run = db.transactionNoRetry.bind(db)
  db.transactionNoRetry = (fn) => withinTransaction(name, () => run(fn))
  return db
}
export async function fixture({ networkOptions }, { onCleanup }) {
  const plc = plcFixture()
  const workers = []
  onCleanup(async () => {
    await Promise.all(workers.map((mf) => mf.dispose()))
  })
  const outboundService = async (req) => {
    const url = new URL(req.url)
    if (
      url.hostname === 'client.fixture.test' &&
      url.port &&
      ['/client-metadata.json', '/jwks.json'].includes(url.pathname)
    ) {
      return fetch('http://127.0.0.1:' + url.port + url.pathname, { redirect: 'error' })
    }
    if (url.hostname === 'localhost' && url.protocol === 'http:' && url.port) {
      const body = req.body ? new Uint8Array(await req.arrayBuffer()) : undefined
      return fetch(req.url, { headers: req.headers, method: req.method, body, redirect: 'error' })
    }
    return plc.outboundService(req)
  }
  const plcClient = networkOptions.plcClient ?? {
    getDocumentData: async (did) => ({ did, ...plc.docs.get(did) }),
    sendOperation: async (did, op) => {
      const response = await plc.outboundService(
        new Request('https://plc.test/' + did, { method: 'POST', body: JSON.stringify(op) }),
      )
      if (!response.ok) throw new Error('PLC fixture rejected operation')
    },
  }
  const idResolver =
    networkOptions.idResolver ??
    new IdResolver({
      plcUrl: 'https://plc.test',
      fetch: (url, init) => plc.outboundService(new Request(url, init)),
    })
  const make = async (idx) => {
    const socket = createServer().listen(0, '127.0.0.1')
    await once(socket, 'listening')
    const port = socket.address().port
    await new Promise((resolve) => socket.close(resolve))
    const recoveryDidKey = (await Secp256k1Keypair.create()).did()
    const opts = networkOptions.pds ?? {}
    const domains = idx ? ['.test' + (idx + 1)] : ['.test', '.example']
    const b = testBindings({
      PDS_SERVICE_HANDLE_DOMAINS: domains.join(','),
      PDS_ADMIN_PASSWORD: ADMIN_PASSWORD,
      PDS_JWT_SECRET: JWT_SECRET,
      PDS_DPOP_SECRET: randomBytes(32).toString('hex'),
      PDS_INVITE_REQUIRED: String(opts.inviteRequired ?? false),
      PDS_ENABLE_DID_DOC_WITH_SESSION: String(opts.enableDidDocWithSession ?? false),
      PDS_RECOVERY_DID_KEY: recoveryDidKey,
      PDS_PORT: String(port),
      PDS_RATE_LIMITS_ENABLED: 'false',
      ...(opts.version ? { PDS_VERSION: opts.version } : {}),
      PDS_LOCAL_DIAGNOSTICS: 'false',
      PDS_BSKY_APP_VIEW_URL: 'https://appview.invalid',
      PDS_BSKY_APP_VIEW_DID: 'did:example:invalid',
      PDS_MOD_SERVICE_URL: opts.modServiceUrl ?? 'https://moderator.invalid',
      PDS_MOD_SERVICE_DID: opts.modServiceDid ?? 'did:example:invalid',
      PDS_SERVICE_NAME: 'Development PDS',
      PDS_EMAIL_FROM_ADDRESS: 'accounts@fixture.test',
      ...networkOptions.bindings,
      ...(opts.disableSsrfProtection === false && { PDS_DISABLE_SSRF_PROTECTION: 'false' }),
      ...(opts.contactEmailAddress && { PDS_CONTACT_EMAIL_ADDRESS: opts.contactEmailAddress }),
      ...(opts.termsOfServiceUrl && { PDS_TERMS_OF_SERVICE_URL: opts.termsOfServiceUrl }),
      ...(opts.privacyPolicyUrl && { PDS_PRIVACY_POLICY_URL: opts.privacyPolicyUrl }),
      ...(opts.blobUploadLimit && { PDS_BLOB_UPLOAD_LIMIT: String(opts.blobUploadLimit) }),
      ...(opts.inviteEpoch !== undefined ? { PDS_INVITE_EPOCH: String(opts.inviteEpoch) } : {}),
      ...(opts.repoBackfillLimitMs !== undefined
        ? { PDS_REPO_BACKFILL_LIMIT_MS: String(opts.repoBackfillLimitMs) }
        : {}),
      ...(opts.inviteInterval !== undefined
        ? { PDS_INVITE_INTERVAL: String(opts.inviteInterval) }
        : {}),
    })
    const mf = worker(b, {
      email: { send_email: [{ name: 'EMAIL' }] },
      host: '127.0.0.1',
      unsafeDirectSockets: [{ host: '127.0.0.1', port }],
      scriptPath: undefined,
      modules: [
        ...(networkOptions.modules ?? []),
        'test/upstream/mail-binding.mjs',
        'test/upstream/wait-until.mjs',
        'dist/worker.mjs',
      ].map((path) => ({
        type: 'ESModule',
        path: resolve(path),
      })),
      async outboundService(req) {
        if (req.url === 'https://mail.fixture.test/') return mailer.receive(req)
        // The registration race installs a Node-side spy on the key lookup
        // immediately after confirmation. Let its deletion run while the
        // production handler is waiting for the real confirmation response.
        if (
          new URL(req.url).pathname === '/xrpc/com.atproto.space.confirmRegistration' &&
          vi.isMockFunction(actorStore.keypair)
        ) {
          const { space } = await req.clone().json()
          const response = await outboundService(req)
          await actorStore.keypair(SpaceRef.parse(space).spaceDid)
          return response
        }
        return outboundService(req)
      },
      ...(networkOptions.outboundService && { outboundService: networkOptions.outboundService }),
    })
    workers.push(mf)
    await mf.ready
    const instance = {
      ...b,
      DB: await mf.getDurableObjectNamespace('DB'),
      BLOBS: await mf.getR2Bucket('BLOBS'),
    }
    if (!idx) env = instance
    if (networkOptions.idResolver) {
      // dev-env lets a test invalidate the in-process cache after a PLC
      // update. Evict that DID in the actual Worker's SQL cache as well.
      const resolve = idResolver.did.resolve.bind(idResolver.did)
      idResolver.did.resolve = async (did, force) => {
        if (force) {
          const result = await instance.DB.getByName('cache').query([
            { sql: 'DELETE FROM did_doc WHERE did=?', args: [did] },
          ])
          if (result.error) throw new Error(result.error)
        }
        return resolve(did, force)
      }
    }
    const url = 'http://localhost:' + port
    const cfg = envToCfg({
      hostname: 'localhost',
      port,
      devMode: true,
      accountDbLocation: 'directory',
      blobstoreDiskLocation: 'blocks',
      recoveryDidKey,
      serviceHandleDomains: domains,
      ...opts,
    })
    const blobstore = (did) => new R2BlobStore(did, instance.BLOBS, undefined, instance.DB)
    const actorStore = new Proxy(new ActorStore(cfg.actorStore, { blobstore }), {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver)
        if (vi.isMockFunction(value)) return value
        return typeof value === 'function'
          ? (...args) => local.run(instance, () => value.apply(receiver, args))
          : value
      },
    })
    const jobs = await mf.getDurableObjectNamespace('JOBS')
    const backgroundQueue = {
      processAll: async () => {
        const response = await mf.dispatchFetch('http://drain.fixture.test/')
        if (response.status !== 204) throw new Error('Unable to drain Worker background queue')
        await jobs.getByName('notifications').drainNotices()
      },
    }

    const jwtSecretKey = () => createSecretKey(Buffer.from(b.PDS_JWT_SECRET))
    const plcRotationKey = await Secp256k1Keypair.import(
      Buffer.from(b.PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX, 'hex'),
    )
    const mailer = mailFixture(cfg, (email) => accountManager.getAccountByEmail(email))
    const accountManager = new AccountManager(cfg, actorStore, idResolver, jwtSecretKey(), mailer)
    const executor = accountManager.db.db.getExecutor()
    const execute = executor.executeQuery.bind(executor)
    executor.executeQuery = (...args) => local.run(instance, () => execute(...args))
    const spaceNotifications = {
      async retryPending() {
        const job = jobs.getByName('notifications')
        await job.ensure(0)
        await job.drainNotices(true)
      },
    }
    const sequencer = new Sequencer('sequencer', { notifyOfUpdate() {} })
    if (networkOptions.single) {
      // Several TestNetworks can share a Vitest file. Each AppView checks
      // the cursor of its own Worker before reading indexed data.
      const curr = sequencer.curr.bind(sequencer)
      sequencer.curr = (...args) => local.run(instance, () => curr(...args))
    }
    const oauth = await oauthFixture(cfg, accountManager, actorStore, b, (fn) =>
      local.run(instance, fn),
    )
    const pds = {
      url,
      port,
      jwtSecretKey,
      asOAuth: oauth.asOAuth,
      ctx: {
        idResolver,
        plcClient,
        plcRotationKey,
        mailer,
        spaceNotifications,
        backgroundQueue,
        sequencer,
        accountManager,
        actorStore,
        blobstore,
        cfg,
        oauthProvider: oauth.provider,
        ...(networkOptions.single && { authVerifier: {}, oauthFixture: oauth }),
      },
      adminAuth: () => 'Basic ' + Buffer.from('admin:' + ADMIN_PASSWORD).toString('base64'),
      adminAuthHeaders: () => ({ authorization: pds.adminAuth() }),
      getAgent() {
        const agent = new AtpAgent({ service: url })
        agent.configureLabelers([EXAMPLE_LABELER])
        return agent
      },
      getClient() {
        const client = new Client({ service: url, fetch: oauth.fetch })
        client.setLabelers([EXAMPLE_LABELER])
        return client
      },
    }
    return pds
  }
  const pds = await make(0),
    extraPdses = []
  if (networkOptions.single) return pds
  for (let i = 1; i <= (networkOptions.extraPdses ?? 0); i++) extraPdses.push(await make(i))
  const network = {
    pds,
    plc: { getClient: () => plcClient },
    extraPdses,
    getSeedClient: () => new SeedClient(network, pds.getAgent(), pds.getClient()),
    processAll: async () => {
      await env.DB.getByName('directory').query([{ sql: 'select 1', args: [] }])
    },
  }
  return network
}
export const noAppViewTest = test
  .extend('networkOptions', { scope: 'file' }, {})
  .extend('network', { scope: 'file' }, fixture)
export function noAppViewTestWithSeed(seed) {
  return noAppViewTest.extend('sc', { scope: 'file' }, async ({ network }) => {
    const sc = network.getSeedClient()
    await seed(sc)
    await network.processAll()
    return sc
  })
}

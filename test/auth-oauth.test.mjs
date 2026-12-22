import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { buildAtprotoLoopbackClientId, oauthClientMetadataSchema } from '@atproto/oauth-types'
import { SignJWT, exportJWK, generateKeyPair } from 'jose'
import { withMail } from './auth-mail.mjs'
import { ok, plcFixture, rpc, signup } from './client.mjs'
import { native } from './native.mjs'
import { testBindings, worker } from './worker.mjs'

const origin = 'http://localhost:8787'
const redirect_uri = 'http://127.0.0.1/'
const navigation = {
  'sec-fetch-mode': 'navigate',
  'sec-fetch-dest': 'document',
  'sec-fetch-site': 'cross-site',
}
const sha = (value) => createHash('sha256').update(value).digest('base64url')

function setup(t, metadata) {
  const bindings = testBindings({
    PDS_LOCAL_DIAGNOSTICS: 'false',
    ...(metadata && { PDS_OAUTH_TRUSTED_CLIENTS: metadata.client_id }),
  })
  const plc = plcFixture()
  const mf = worker(bindings, {
    outboundService: (req) =>
      req.url === metadata?.client_id ? Response.json(metadata) : plc.outboundService(req),
  })
  t.after(() => mf.dispose())
  return { bindings, mf, metadata }
}

// Node fetch rewrites Sec-Fetch-Mode. Use the same native PDS app on a
// second ephemeral listener so request() can preserve browser metadata.
async function nativeBrowser(t, metadata) {
  const dir = await mkdtemp(join(tmpdir(), 'pds-oauth-'))
  const bindings = testBindings()
  const pds = await native(dir, bindings, plcFixture(), {
    trustedOAuthClients: metadata ? [metadata.client_id] : [],
  })
  // Substitute only the remote client metadata response on the Node server.
  if (metadata) {
    const manager = pds.pds.ctx.oauthProvider.clientManager
    manager.metadataGetter.get = async (url) => {
      assert.equal(url, metadata.client_id)
      return manager.validateClientMetadata(url, oauthClientMetadataSchema.parse(metadata))
    }
  }
  // Observe the messages the native Nodemailer JSON transport compiles.
  // The workerd counterpart reads delivered MIME in its local outbox.
  const messages = []
  pds.pds.ctx.mailer.transporter.use('compile', ({ data }, next) => {
    messages.push({ subject: data.subject, to: data.to })
    next()
  })
  function code(purpose, email) {
    const prefix = 'Your localhost PDS ' + purpose + ' code is '
    const index = messages.findIndex((m) => m.to === email && m.subject.startsWith(prefix))
    assert.notEqual(index, -1, 'Missing native ' + purpose + ' message')
    return messages.splice(index, 1)[0].subject.slice(prefix.length)
  }
  const server = createServer(pds.pds.app)
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await pds.dispose()
    await rm(dir, { recursive: true, force: true })
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const dispatchFetch = async (url, init) => {
    const target = new URL(url)
    assert.equal(target.origin, origin)
    const req = request({
      host: '127.0.0.1',
      port: server.address().port,
      path: target.pathname + target.search,
      method: init.method,
      headers: { ...init.headers, host: target.host },
    })
    const response = once(req, 'response')
    req.end(init.body)
    const [res] = await response
    const headers = new Headers()
    for (const [name, values] of Object.entries(res.headersDistinct)) {
      for (const value of values) headers.append(name, value)
    }
    const parts = []
    for await (const chunk of res) parts.push(chunk)
    return new Response(parts.length ? Buffer.concat(parts) : null, {
      status: res.statusCode,
      headers,
    })
  }
  return { mf: { dispatchFetch }, bindings, metadata, code }
}

function parParams(verifier, scope = 'atproto', client_id = 'http://localhost') {
  return {
    client_id,
    redirect_uri,
    scope,
    response_type: 'code',
    state: randomUUID(),
    code_challenge: sha(verifier),
    code_challenge_method: 'S256',
  }
}

async function client(alg = 'ES256') {
  const { privateKey, publicKey } = await generateKeyPair(alg)
  const jwk = await exportJWK(publicKey)
  return (path, nonce, access, htm = 'POST') =>
    new SignJWT({
      htu: origin + path,
      htm,
      nonce,
      ath: access ? sha(access) : undefined,
    })
      .setProtectedHeader({ typ: 'dpop+jwt', alg, jwk })
      .setIssuedAt()
      .setJti(randomUUID())
      .sign(privateKey)
}

const post = (mf, path, body, headers) =>
  mf.dispatchFetch(origin + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })

function browserApi(mf, referer, page) {
  const jar = new Map()
  function collect(response) {
    for (const value of response.headers.getSetCookie()) {
      const [name, cookie] = value.split(';', 1)[0].split('=')
      jar.set(name, cookie)
    }
  }
  collect(page)
  for (const name of ['csrf-token', 'dev-id', 'ses-id']) assert.ok(jar.get(name))
  const cookies = () => Array.from(jar, ([k, v]) => k + '=' + v).join('; ')
  async function api(endpoint, body, { csrf = jar.get('csrf-token'), bearer } = {}) {
    const path = '/@atproto/oauth-provider/~api/' + endpoint
    const headers = {
      origin,
      referer,
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'same-origin',
      cookie: cookies(),
      'x-csrf-token': csrf,
      ...(bearer && { authorization: 'Bearer ' + bearer }),
    }
    const response =
      body === undefined
        ? await mf.dispatchFetch(origin + path, { headers })
        : await post(mf, path, body, headers)
    collect(response)
    return response
  }
  return { api, collect, cookies }
}

test('the account page references upstream assets with the original bytes and cache validators', async (t) => {
  const { mf } = setup(t)
  const response = await mf.dispatchFetch(origin + '/account', { headers: navigation })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/)
  assert.equal(response.headers.get('x-frame-options'), 'DENY')
  const page = await response.text()
  const path = createRequire(import.meta.url).resolve(
    '@atproto/oauth-provider-ui/bundle-manifest.json',
  )
  const manifest = JSON.parse(await readFile(path, 'utf8'))
  const prefix = origin + '/@atproto/oauth-provider/~assets/'
  const files = Object.entries(manifest)
  assert.equal(files.length, 123)
  for (const [file, item] of files) {
    if (item.mime === 'text/css' || (item.isEntry && item.name === 'account-page')) {
      assert.ok(page.includes('/@atproto/oauth-provider/~assets/' + file))
    }
    const bytes = item.data
      ? Buffer.from(item.data, 'base64')
      : await readFile(join(dirname(path), file))
    assert.deepEqual(await readFile(join('dist/assets', file)), bytes, file)
  }
  const [file, item] = files.find(([, item]) => item.isEntry && item.name === 'account-page')
  const get = await mf.dispatchFetch(prefix + file)
  assert.equal(get.status, 200)
  assert.equal(get.headers.get('etag'), item.sha256)
  assert.match(get.headers.get('cache-control'), /immutable/)
  assert.deepEqual(Buffer.from(await get.arrayBuffer()), await readFile(join('dist/assets', file)))
  const head = await mf.dispatchFetch(prefix + file, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('etag'), item.sha256)
  assert.equal(await head.text(), '')
  const cached = await mf.dispatchFetch(prefix + file, {
    headers: { 'if-none-match': item.sha256 },
  })
  assert.equal(cached.status, 304)
  assert.equal(await cached.text(), '')
})

test('each advertised DPoP algorithm verifies a Node client proof and challenges for a nonce', async (t) => {
  const { mf } = setup(t)
  const meta = await ok(mf.dispatchFetch(origin + '/.well-known/oauth-authorization-server'))
  assert.equal(meta.issuer, origin)
  assert.equal(meta.require_pushed_authorization_requests, true)
  assert.equal(meta.dpop_signing_alg_values_supported.length, 10)
  for (const alg of meta.dpop_signing_alg_values_supported) {
    const sign = await client(alg)
    const dpop = await sign('/oauth/par')
    const challenge = await post(mf, '/oauth/par', parParams(randomUUID()), { dpop })
    assert.equal((await challenge.json()).error, 'use_dpop_nonce', alg)
    assert.ok(challenge.headers.get('dpop-nonce'), alg)
  }
})

async function beginAuthorization({ mf, metadata }, approved = 'atproto') {
  const sign = await client()
  const code_verifier = randomBytes(64).toString('base64url')
  const params = parParams(
    code_verifier,
    metadata?.scope ?? approved,
    metadata?.client_id ?? buildAtprotoLoopbackClientId({ scope: approved }),
  )
  const { client_id } = params
  const challenge = await post(mf, '/oauth/par', params, { dpop: await sign('/oauth/par') })
  assert.equal((await challenge.json()).error, 'use_dpop_nonce')
  const nonce = challenge.headers.get('dpop-nonce')
  const dpop = await sign('/oauth/par', nonce)
  const par = await post(mf, '/oauth/par', params, { dpop })
  assert.equal(par.status, 201)
  const { request_uri } = await par.json()
  const replay = await post(mf, '/oauth/par', params, { dpop })
  assert.equal((await replay.json()).error, 'invalid_dpop_proof')

  const referer = origin + '/oauth/authorize?' + new URLSearchParams({ client_id, request_uri })
  const page = await mf.dispatchFetch(referer, { headers: navigation })
  assert.equal(page.status, 200)
  assert.match(await page.text(), /authorization-page-/)
  return { ...browserApi(mf, referer, page), sign, params, code_verifier, nonce }
}

async function authorize(fixture, approved = 'atproto') {
  const { mf, bindings } = fixture
  const grant = await beginAuthorization(fixture, approved)
  const { api, collect, cookies, sign, params, code_verifier } = grant
  const { client_id } = params
  let nonce = grant.nonce
  const { code: inviteCode } = await ok(
    rpc(mf, 'com.atproto.server.createInviteCode', {
      admin: bindings.PDS_ADMIN_PASSWORD,
      body: { useCount: 1 },
    }),
  )
  const user = {
    handle: 'octavia.test',
    email: 'octavia@example.com',
    locale: 'en',
    password: randomUUID(),
    remember: true,
    inviteCode,
  }
  const rejected = await api('sign-up', user, { csrf: '0'.repeat(24) })
  assert.equal(rejected.status, 400)
  assert.match((await rejected.json()).error_description, /CSRF/)
  const {
    account: { did },
  } = await ok(api('sign-up', user))
  assert.match(did, /^did:plc:/)
  assert.deepEqual(await ok(api('consent-terms', { did })), { terms: [] })
  const { url } = await ok(api('consent', { did, scope: approved }))
  const callback = new URL(url)
  assert.equal(callback.searchParams.get('state'), params.state)
  assert.equal(callback.searchParams.get('redirect_uri'), redirect_uri)
  const code = callback.searchParams.get('code')
  assert.ok(code)

  async function exchange(path, body) {
    const res = await post(mf, path, { client_id, ...body }, { dpop: await sign(path, nonce) })
    nonce = res.headers.get('dpop-nonce')
    return res
  }
  const token = await ok(
    exchange('/oauth/token', {
      grant_type: 'authorization_code',
      redirect_uri,
      code_verifier,
      code,
    }),
  )
  assert.equal(token.token_type, 'DPoP')
  assert.equal(token.sub, did)
  async function resource(
    nsid,
    body,
    access = token.access_token,
    method = body === undefined ? 'GET' : 'POST',
  ) {
    const path = '/xrpc/' + nsid
    const result = await rpc(mf, nsid, {
      method,
      body,
      headers: {
        authorization: 'DPoP ' + access,
        dpop: await sign(path, nonce, access, method),
      },
    })
    nonce = result.headers.get('dpop-nonce') ?? nonce
    return result
  }
  async function silent(scope) {
    const params = {
      ...parParams(randomBytes(64).toString('base64url'), scope, client_id),
      prompt: 'none',
      login_hint: user.handle,
    }
    const par = await exchange('/oauth/par', params)
    assert.equal(par.status, 201)
    const { request_uri } = await par.json()
    const page = await mf.dispatchFetch(
      origin + '/oauth/authorize?' + new URLSearchParams({ client_id, request_uri }),
      {
        headers: { ...navigation, cookie: cookies() },
        redirect: 'manual',
      },
    )
    assert.equal(page.status, 303)
    collect(page)
    await page.text()
    const callback = new URL(page.headers.get('location'))
    assert.equal(callback.searchParams.get('state'), params.state)
    return callback.searchParams
  }
  const refresh = (refresh_token) =>
    exchange('/oauth/token', { grant_type: 'refresh_token', refresh_token })
  return { did, user, token, resource, exchange, refresh, silent, client_id, api }
}

test('OAuth PAR, browser invite signup, consent, proof-bound API access, refresh and revocation', async (t) => {
  const { did, token, resource, exchange, refresh } = await authorize(setup(t))
  const identity = await ok(resource('com.atproto.server.getSession'))
  assert.equal(identity.did, did)
  assert.equal('email' in identity, false, 'identity-only scope must withhold email')
  const denied = await resource('com.atproto.server.deactivateAccount', {})
  assert.equal(denied.status, 403)
  assert.match((await denied.json()).message, /account:status\?action=manage/)
  const next = await ok(refresh(token.refresh_token))
  assert.notEqual(next.refresh_token, token.refresh_token)
  await ok(exchange('/oauth/revoke', { token: next.refresh_token }))
  const revoked = await refresh(next.refresh_token)
  assert.equal((await revoked.json()).error, 'invalid_grant')
})

test('OAuth status permission allows deactivation and revokes credentials', async (t) => {
  const fixture = setup(t)
  const { mf } = fixture
  const { did, user, resource } = await authorize(fixture, 'atproto account:status?action=manage')
  const server = 'com.atproto.server.'
  const { accessJwt: token } = await ok(
    rpc(mf, server + 'createSession', {
      body: { identifier: user.handle, password: user.password },
    }),
  )
  await ok(rpc(mf, server + 'createAppPassword', { token, body: { name: 'Tablet' } }))
  const refused = await resource(server + 'activateAccount', undefined, undefined, 'POST')
  assert.match((await refused.json()).message, /account management page/)
  await ok(resource(server + 'deactivateAccount', {}))
  assert.deepEqual(await ok(rpc(mf, 'com.atproto.sync.getRepoStatus', { params: { did } })), {
    did,
    active: false,
    status: 'deactivated',
  })
  assert.deepEqual(await ok(rpc(mf, server + 'listAppPasswords', { token })), { passwords: [] })
  const revoked = await resource(server + 'getSession')
  assert.equal(revoked.status, 401)
  await revoked.text()
})

test('account page API manages ephemeral and remembered sessions, email OTP and deletion', async (t) => {
  const { mf, bindings, code } = await withMail(t)
  const password = randomUUID()
  const { did, handle } = await signup(mf, bindings, 'luca.test', password)
  const email = handle + '@example.com'
  const referer = origin + '/account'
  const page = await mf.dispatchFetch(referer, { headers: navigation })
  assert.equal(page.status, 200)
  await page.text()
  const { api } = browserApi(mf, referer, page)
  const signIn = (remember) =>
    ok(api('sign-in', { identifier: handle, password, locale: 'en', remember }))
  const devices = 'account-sessions?' + new URLSearchParams({ did })
  const { ephemeralToken } = await signIn(false)
  assert.ok(ephemeralToken)
  assert.deepEqual(await ok(api('device-sessions')), [])
  assert.deepEqual(await ok(api(devices, undefined, { bearer: ephemeralToken })), [])
  assert.equal((await signIn(true)).account.did, did)
  assert.equal((await ok(api('device-sessions')))[0].account.did, did)
  assert.equal((await ok(api(devices)))[0].isCurrentDevice, true)
  await ok(api('verify-email-request', { did }))
  const confirmation = await ok(
    api('verify-email-confirm', {
      did,
      email,
      token: await code('email confirmation', email),
    }),
  )
  assert.equal(confirmation.account.emailVerified, true)
  assert.equal((await ok(api('enable-email-otp', { did }))).account.emailAuthFactor, true)
  const challenge = await api('disable-email-otp', { did })
  assert.equal((await challenge.json()).error, 'second_authentication_factor_required')
  const disabled = await ok(
    api('disable-email-otp', { did, token: await code('email update', email) }),
  )
  assert.equal(disabled.account.emailAuthFactor, false)
  await ok(api('sign-out', { did }))
  assert.deepEqual(await ok(api('device-sessions')), [])
  await signIn(true)
  const changed = await ok(api('update-handle', { did, handle: 'luca-two.test' }))
  assert.equal(changed.account.handle, 'luca-two.test')
  assert.equal((await ok(api('deactivate-account', { did }))).account.deactivated, true)
  assert.equal((await ok(api('reactivate-account', { did }))).account.deactivated, false)
  await ok(api('delete-account-request', { did }))
  const deleted = await ok(
    api('delete-account-confirm', {
      did,
      password,
      token: await code('account deletion', email),
    }),
  )
  assert.equal(deleted.success, true)
  assert.deepEqual(await ok(api('device-sessions')), [])
})

test('consent narrows requested permissions, including silent authorization and refresh', async (t) => {
  for (const [name, fixture] of [
    ['native', nativeBrowser],
    ['worker', setup],
  ]) {
    await t.test(name, async (t) => {
      const collection = 'app.bsky.feed.post'
      const scope = 'atproto account:email repo:' + collection + '?action=create'
      // The client asks for delete, which the account owner excludes.
      // An unrequested scope in the consent body cannot expand the grant.
      // Loopback clients never persist consent. Use a discoverable client
      // trusted by this test PDS so it can request prompt=none.
      const metadata = {
        client_id: 'https://client.pdsflare.dev/client-metadata.json',
        client_uri: 'https://client.pdsflare.dev/',
        client_name: 'Test client',
        redirect_uris: [redirect_uri],
        grant_types: ['authorization_code', 'refresh_token'],
        application_type: 'native',
        dpop_bound_access_tokens: true,
        token_endpoint_auth_method: 'none',
        scope: scope + ' repo:' + collection + '?action=delete',
      }
      const { did, user, resource, token, refresh, silent } = await authorize(
        await fixture(t, metadata),
        scope + ' identity:*',
      )
      assert.equal(token.scope, scope)
      const session = await ok(resource('com.atproto.server.getSession'))
      assert.equal(session.email, user.email)
      assert.equal(session.emailConfirmed, false)
      const post = await ok(
        resource('com.atproto.repo.createRecord', {
          repo: did,
          collection,
          record: { $type: collection, text: 'With consent', createdAt: new Date().toISOString() },
        }),
      )
      const remove = (access) =>
        resource(
          'com.atproto.repo.deleteRecord',
          {
            repo: did,
            collection,
            rkey: post.uri.split('/').at(-1),
          },
          access,
        )
      const denied = await remove(token.access_token)
      assert.equal(denied.status, 403)
      assert.match((await denied.json()).message, /Missing required scope/)
      const next = await ok(refresh(token.refresh_token))
      assert.equal(next.scope, scope)
      const refused = await remove(next.access_token)
      assert.equal(refused.status, 403)
      await refused.text()
      const prompt = await silent(metadata.scope)
      assert.equal(prompt.get('error'), 'consent_required')
      assert.equal(prompt.has('code'), false)
      assert.ok((await silent(scope)).get('code'))
    })
  }
})

test('a browser can reject a pending OAuth request and preserve the client state', async (t) => {
  for (const [name, create] of [
    ['native', nativeBrowser],
    ['worker', setup],
  ]) {
    await t.test(name, async (t) => {
      const { api, params } = await beginAuthorization(await create(t))
      const { url } = await ok(api('reject', {}))
      const result = new URL(url).searchParams
      assert.equal(result.get('state'), params.state)
      assert.equal(result.get('error'), 'access_denied')
      assert.equal(result.has('code'), false)
    })
  }
})

test('the account manager lists and revokes another device and a proof-bound OAuth session', async (t) => {
  for (const [name, create] of [
    ['native', nativeBrowser],
    ['worker', setup],
  ]) {
    await t.test(name, async (t) => {
      const fixture = await create(t)
      const {
        did,
        user,
        token,
        resource,
        refresh,
        client_id,
        api: original,
      } = await authorize(fixture)
      const referer = origin + '/account'
      const page = await fixture.mf.dispatchFetch(referer, { headers: navigation })
      assert.equal(page.status, 200)
      await page.text()
      const { api } = browserApi(fixture.mf, referer, page)
      await ok(
        api('sign-in', {
          identifier: user.email,
          password: user.password,
          locale: 'en',
          remember: true,
        }),
      )
      const query = '?' + new URLSearchParams({ did })
      const devices = () => ok(api('account-sessions' + query))
      const sessions = () => ok(api('oauth-sessions' + query))
      const devicesBefore = await devices()
      assert.equal(devicesBefore.length, 2)
      const current = devicesBefore.find((d) => d.isCurrentDevice)
      const other = devicesBefore.find((d) => !d.isCurrentDevice)
      assert.notEqual(current.deviceId, other.deviceId)
      assert.deepEqual(await ok(api('revoke-account-session', { did, deviceId: other.deviceId })), {
        success: true,
      })
      assert.deepEqual(
        (await devices()).map((d) => d.deviceId),
        [current.deviceId],
      )
      assert.deepEqual(await ok(original('device-sessions')), [])

      const grants = await sessions()
      assert.equal(grants.length, 1)
      const [grant] = grants
      assert.equal(grant.clientId, client_id)
      assert.equal(grant.scope, token.scope)
      assert.equal(grant.active, true)
      assert.equal((await ok(resource('com.atproto.server.getSession'))).did, did)
      assert.deepEqual(await ok(api('revoke-oauth-session', { did, tokenId: grant.tokenId })), {
        success: true,
      })
      assert.deepEqual(await sessions(), [])
      const revoked = await resource('com.atproto.server.getSession')
      assert.equal(revoked.status, 401)
      await revoked.text()
      assert.equal((await (await refresh(token.refresh_token)).json()).error, 'invalid_grant')
    })
  }
})

test('password and app-password XRPC sessions appear in neither Devices nor Apps', async (t) => {
  for (const [name, create] of [
    ['native', nativeBrowser],
    ['worker', setup],
  ]) {
    await t.test(name, async (t) => {
      const { mf, bindings } = await create(t)
      const password = randomUUID()
      const { did, handle } = await signup(mf, bindings, 'luca.test', password)
      const referer = origin + '/account'
      const page = await mf.dispatchFetch(referer, { headers: navigation })
      assert.equal(page.status, 200)
      await page.text()
      const { api } = browserApi(mf, referer, page)
      await ok(api('sign-in', { identifier: handle, password, locale: 'en', remember: true }))
      const query = '?' + new URLSearchParams({ did })
      const devices = () => ok(api('account-sessions' + query))
      const apps = () => ok(api('oauth-sessions' + query))
      const initial = await devices()
      assert.equal(initial.length, 1)
      assert.equal(initial[0].isCurrentDevice, true)
      assert.deepEqual(await apps(), [])

      const login = (secret) =>
        ok(
          rpc(mf, 'com.atproto.server.createSession', {
            body: { identifier: handle, password: secret },
            headers: { 'user-agent': 'Tablet client/1.0' },
          }),
        )
      const primary = await login(password)
      const app = await ok(
        rpc(mf, 'com.atproto.server.createAppPassword', {
          token: primary.accessJwt,
          body: { name: 'Tablet' },
        }),
      )
      const tablet = await login(app.password)
      assert.deepEqual(
        (await devices()).map((device) => device.deviceId),
        [initial[0].deviceId],
      )
      assert.deepEqual(await apps(), [])

      // Signing out the browser leaves both independent JWT sessions usable.
      await ok(api('sign-out', { did }))
      assert.deepEqual(await ok(api('device-sessions')), [])
      for (const session of [primary, tablet]) {
        const refreshed = await ok(
          rpc(mf, 'com.atproto.server.refreshSession', {
            method: 'POST',
            token: session.refreshJwt,
          }),
        )
        assert.equal(refreshed.did, did)
      }
    })
  }
})

test('handle checks, email changes and password recovery use the provider account API and its real mail codes', async (t) => {
  for (const [name, create] of [
    ['native', nativeBrowser],
    ['worker', withMail],
  ]) {
    await t.test(name, async (t) => {
      const { mf, bindings, code } = await create(t)
      const referer = origin + '/account'
      const page = await mf.dispatchFetch(referer, { headers: navigation })
      assert.equal(page.status, 200)
      await page.text()
      const { api } = browserApi(mf, referer, page)
      const handle = 'juno.test'
      assert.deepEqual(await ok(api('verify-handle-availability', { handle })), { available: true })
      const password = randomUUID()
      const { did } = await signup(mf, bindings, handle, password)
      const email = handle + '@example.com'
      const locale = 'en'
      const login = (identifier, password) =>
        ok(api('sign-in', { identifier, password, locale, remember: true }))
      assert.equal((await login(email, password)).account.did, did)
      await ok(api('verify-email-request', { did, locale }))
      const verified = await ok(
        api('verify-email-confirm', {
          did,
          email,
          token: await code('email confirmation', email),
        }),
      )
      assert.equal(verified.account.emailVerified, true)
      assert.deepEqual(await ok(api('update-email-request', { did, locale })), {
        tokenRequired: true,
      })
      const replacement = 'juno-alternate@example.com'
      const change = await ok(
        api('update-email-confirm', {
          did,
          email: replacement,
          token: await code('email update', email),
          locale,
        }),
      )
      assert.equal(change.account.email, replacement)
      assert.equal(change.account.emailVerified, false)
      await ok(api('sign-out', { did }))
      assert.deepEqual(
        await ok(api('reset-password-request', { identifier: replacement, locale })),
        { success: true },
      )
      const nextPassword = randomUUID()
      const token = await code('password reset', replacement)
      assert.deepEqual(await ok(api('reset-password-confirm', { token, password: nextPassword })), {
        success: true,
      })
      assert.equal((await login(replacement, nextPassword)).account.did, did)
    })
  }
})

test('OAuth signup enforces configured hCaptcha and sends the pinned site verification form', async (t) => {
  const bindings = testBindings({
    PDS_HCAPTCHA_SITE_KEY: 'fixture-site',
    PDS_HCAPTCHA_SECRET_KEY: randomUUID(),
    PDS_HCAPTCHA_TOKEN_SALT: randomUUID(),
  })
  const attempts = []
  const plc = plcFixture()
  const mf = worker(bindings, {
    outboundService: async (req) => {
      if (req.url !== 'https://api.hcaptcha.com/siteverify') return plc.outboundService(req)
      const body = new URLSearchParams(await req.text())
      attempts.push(body)
      return Response.json({
        success: body.get('response') === 'accepted',
        hostname: 'localhost',
        challenge_ts: new Date().toISOString(),
      })
    },
  })
  t.after(() => mf.dispose())
  const { api } = await beginAuthorization({ mf })
  const { code: inviteCode } = await ok(
    rpc(mf, 'com.atproto.server.createInviteCode', {
      admin: bindings.PDS_ADMIN_PASSWORD,
      body: { useCount: 1 },
    }),
  )
  const account = {
    handle: 'challenge.test',
    email: 'challenge@example.com',
    locale: 'en',
    remember: true,
    inviteCode,
    password: randomUUID(),
  }
  const missing = await api('sign-up', account)
  assert.equal((await missing.json()).error, 'captcha_required')
  assert.equal(attempts.length, 0)
  const rejected = await api('sign-up', { ...account, hcaptchaToken: 'rejected' })
  assert.equal((await rejected.json()).error, 'captcha_rejected')
  assert.equal(plc.docs.size, 0)
  const result = await ok(api('sign-up', { ...account, hcaptchaToken: 'accepted' }))
  assert.equal(result.account.handle, account.handle)
  assert.equal(plc.docs.size, 1)
  assert.equal(attempts.length, 2)
  for (const form of attempts) {
    assert.equal(form.get('secret'), bindings.PDS_HCAPTCHA_SECRET_KEY)
    assert.equal(form.get('sitekey'), bindings.PDS_HCAPTCHA_SITE_KEY)
    assert.equal(form.get('behavior_type'), 'signup')
    const tokens = JSON.parse(form.get('client_tokens'))
    for (const field of ['hashedEmail', 'hashedIdentifier', 'hashedIp']) {
      assert.equal(Buffer.from(tokens[field], 'base64').length, 32)
    }
    assert.ok(!form.toString().includes('challenge'))
  }
})

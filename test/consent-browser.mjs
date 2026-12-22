// Exercise the real authorization UI on the two runtimes, using a public
// loopback client. Chrome's callback is fulfilled in-process.
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildAtprotoLoopbackClientId } from '@atproto/oauth-types'
import { SignJWT, exportJWK, generateKeyPair } from 'jose'
import { native } from './native.mjs'
import { plcFixture, signup } from './client.mjs'
import { testBindings, worker } from './worker.mjs'
const { chromium } = await import(process.env.PDS_PLAYWRIGHT_MODULE || 'playwright-core')

async function grant(browser, origin, account, password) {
  const { publicKey, privateKey } = await generateKeyPair('ES256')
  const jwk = await exportJWK(publicKey)
  const client_id = buildAtprotoLoopbackClientId({ scope: 'atproto' })
  const redirect_uri = 'http://127.0.0.1/'
  let nonce
  async function send(path, data) {
    const htu = origin + '/oauth/' + path
    const proof = await new SignJWT({ htu, htm: 'POST', nonce })
      .setProtectedHeader({ typ: 'dpop+jwt', alg: 'ES256', jwk })
      .setIssuedAt()
      .setJti(randomUUID())
      .sign(privateKey)
    const response = await fetch(htu, {
      redirect: 'error',
      method: 'POST',
      headers: { dpop: proof, 'content-type': 'application/json' },
      body: JSON.stringify({ client_id, redirect_uri, ...data }),
    })
    nonce = response.headers.get('dpop-nonce')
    return response.json()
  }
  const code_verifier = randomBytes(64).toString('base64url')
  const state = randomUUID()
  const params = {
    scope: 'atproto',
    response_type: 'code',
    state,
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(code_verifier).digest('base64url'),
  }
  assert.equal((await send('par', params)).error, 'use_dpop_nonce')
  const { request_uri } = await send('par', params)
  assert.ok(request_uri)
  const context = await browser.newContext({ serviceWorkers: 'block', locale: 'en-US' })
  let callback
  const errors = []
  try {
    await context.route('**/*', (route) => {
      const target = new URL(route.request().url())
      if (target.origin === origin) return route.continue()
      if (
        target.origin + '/' === redirect_uri &&
        target.pathname === '/' &&
        target.searchParams.has('code')
      ) {
        callback = target.searchParams
        return route.fulfill({
          status: 200,
          contentType: 'text/plain',
          body: 'Signed in to loopback client',
        })
      }
      return route.abort()
    })
    const page = await context.newPage()
    page.on('pageerror', (e) => errors.push(e.name))
    page.setDefaultTimeout(8000)
    await page.goto(origin + '/oauth/authorize?' + new URLSearchParams({ client_id, request_uri }))
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await page.getByLabel('Username or Email').fill(account.handle)
    await page.getByPlaceholder('Enter your password').fill(password)
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await page.getByRole('button', { name: 'Authorize', exact: true }).click()
    await page.getByText('Signed in to loopback client').waitFor()
    assert.deepEqual(errors, [])
    assert.equal(callback.get('state'), state)
    const token = await send('token', {
      grant_type: 'authorization_code',
      code_verifier,
      code: callback.get('code'),
    })
    assert.equal(token.sub, account.did)
    assert.equal(token.token_type, 'DPoP')
    return { scope: token.scope, type: token.token_type }
  } finally {
    await context.close()
  }
}
async function run(browser, mode) {
  const root = await mkdtemp(join(tmpdir(), 'pds-consent-'))
  const listener = createServer()
  let instance
  try {
    await once(listener.listen(0, '127.0.0.1'), 'listening')
    const port = listener.address().port
    const origin = 'http://localhost:' + port
    const bindings = testBindings({ PDS_PORT: String(port) })
    const plc = plcFixture()
    if (mode === 'native') {
      instance = await native(root, bindings, plc, { port })
      listener.on('request', instance.pds.app)
    } else {
      await new Promise((r) => listener.close(r))
      instance = worker(bindings, {
        host: '127.0.0.1',
        unsafeDirectSockets: [{ host: '127.0.0.1', port }],
        outboundService: plc.outboundService,
      })
      await instance.ready
    }
    const password = randomUUID()
    const actor = await signup(instance, bindings, 'chrome.test', password)
    const result = await grant(browser, origin, actor, password)
    console.log('Chrome passed', mode, 'OAuth sign-in, consent, redirect and DPoP token exchange')
    return result
  } finally {
    if (listener.listening) {
      listener.closeAllConnections()
      await new Promise((r) => listener.close(r))
    }
    await instance?.dispose()
    await rm(root, { recursive: true, force: true })
  }
}
const browser = await chromium.launch({
  channel: 'chrome',
  headless: true,
  args: ['--disable-background-networking', '--disable-sync', '--no-proxy-server'],
})
try {
  assert.deepEqual(await run(browser, 'native'), await run(browser, 'worker'))
} finally {
  await browser.close()
}

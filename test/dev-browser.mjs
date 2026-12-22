// Optional smoke test with Playwright Core and a local Chrome installation.
// See docs/development.md. The browser cannot leave this temporary test site.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { localServer } from './dev-fixture.mjs'

const { chromium } = await import(process.env.PDS_PLAYWRIGHT_MODULE || 'playwright-core')
await using local = await localServer()
const invite = await local.start()
const password = randomUUID()
const username = 'browser' + randomUUID().slice(0, 8)
const email = username + '@example.com'
const handle = username + '.test'
const errors = []
const browser = await chromium.launch({
  channel: 'chrome',
  headless: true,
  args: ['--disable-background-networking', '--disable-sync', '--no-proxy-server'],
})
try {
  async function accountPage() {
    const context = await browser.newContext({ serviceWorkers: 'block', locale: 'en-US' })
    await context.route('**/*', (route) =>
      new URL(route.request().url()).origin === local.origin ? route.continue() : route.abort(),
    )
    const page = await context.newPage()
    page.on('pageerror', (error) => errors.push(error.name))
    page.on('response', (res) => {
      if (res.status() >= 400) errors.push(res.status() + ' ' + new URL(res.url()).pathname)
    })
    page.setDefaultTimeout(10_000)
    await page.goto(local.origin + '/account')
    return page
  }
  const button = (page, name) => page.getByRole('button', { name, exact: true }).click()
  const signup = await accountPage()
  await button(signup, 'Create a new account')
  await signup.getByRole('textbox', { name: 'Type your username' }).fill(username)
  await button(signup, 'Next')
  await signup.getByLabel('Invite code').fill(invite)
  await signup.getByLabel('Email').fill(email)
  await signup.getByPlaceholder('Enter a password').fill(password)
  await button(signup, 'Sign up')
  await signup.getByRole('heading', { name: 'Home' }).waitFor()
  await signup.context().close()

  // A fresh server process and clean cookie jar must find the same account.
  await local.start()
  const page = await accountPage()
  await button(page, 'Sign in')
  await page.getByLabel('Username or Email').fill(handle)
  await page.getByPlaceholder('Enter your password').fill(password)
  await button(page, 'Sign in')
  await page.getByRole('link', { name: 'Account', exact: true }).click()
  await page.getByRole('heading', { name: 'Account' }).waitFor()
  assert.equal(new URL(page.url()).pathname, '/account/u/' + handle + '/manage')
  await button(page, 'Verify')
  await button(page, 'Send verification code')
  await page.getByLabel('Verification code').waitFor()
  let code
  for (let i = 0; i < 10 && !code; i++) {
    const mail = await local.command('mail')
    code = mail.match(/confirmation code is ([A-Z0-9-]+)/)?.[1]
  }
  assert.ok(code, 'Missing local confirmation code')
  await page.getByLabel('Verification code').fill(code)
  await button(page, 'Submit')
  await page.getByRole('heading', { name: 'Email verified' }).waitFor()
  assert.deepEqual(errors, [])
  console.log('Chrome passed signup, process restart, sign-in and email verification')
} finally {
  await browser.close()
}

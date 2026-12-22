// Test-only Cloudflare Email binding. Forward only the fully rendered message
// to the local Miniflare outbound service, where the native suite observes it.
import app from './wait-until.mjs'
export * from './wait-until.mjs'

const EMAIL = {
  async send(message) {
    const response = await fetch('https://mail.fixture.test/', {
      method: 'POST',
      headers: { 'x-test-recipient': message.to },
      body: message.raw,
    })
    if (!response.ok) throw new Error('Failed local email delivery')
  },
}
export default {
  ...app,
  fetch(request, env, ctx) {
    return app.fetch(request, Object.assign(Object.create(env), { EMAIL }), ctx)
  },
}

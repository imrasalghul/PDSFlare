import { createTransport } from 'nodemailer'
import { ServerMailer } from 'pds-upstream/mailer/index.js'

const methods = {
  'email confirmation': 'sendConfirmEmail',
  'email update': 'sendUpdateEmail',
  'sign-in': 'sendSignInAuthFactor',
  'password reset': 'sendResetPassword',
  'account deletion': 'sendAccountDelete',
  'PLC update': 'sendPlcOperation',
}

// Translate the actual delivered MIME back into the observation points used
// by native vi.spyOn assertions. Preserve its subject, recipient and HTML.
export function mailFixture(cfg, accountByEmail) {
  const mailer = new ServerMailer(
    createTransport({ jsonTransport: true }),
    null,
    cfg.branding,
    cfg.oauth.issuer,
  )
  const template = mailer.sendTemplate.bind(mailer)
  mailer.sendTemplate = async (name, params, options) =>
    options.html ? mailer.transporter.sendMail(options) : template(name, params, options)
  mailer.receive = async (req: Request) => {
    const to = req.headers.get('x-test-recipient')
    const mime = await req.text()
    const subject = /^Subject: (.+)$/im.exec(mime)?.[1]
    const part = mime.split(/Content-Type: text\/html/i)[1]
    if (!part || !subject) throw new Error('Missing email subject or HTML')
    const raw = part.slice(part.indexOf('\r\n\r\n') + 4).split('\r\n--')[0]
    const html = /Content-Transfer-Encoding: base64/i.test(part)
      ? Buffer.from(raw, 'base64').toString()
      : raw
          .replace(/=\r\n/g, '')
          .replace(/=([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    const match =
      / (email confirmation|email update|sign-in|password reset|account deletion|PLC update) code is ([A-Z0-9-]+)$/.exec(
        subject,
      )
    if (!match) throw new Error('Unrecognized local delivery')
    const [, purpose, token] = match
    const params = { token }
    if (purpose === 'sign-in' || purpose === 'password reset') {
      params.handle = (await accountByEmail(to)).handle
    }
    await mailer[methods[purpose]](params, { to, subject, html })
    return new Response(null, { status: 204 })
  }
  return mailer
}

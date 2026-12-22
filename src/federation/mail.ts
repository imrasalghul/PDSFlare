import { EmailMessage } from 'cloudflare:email'
import { Readable } from 'node:stream'
import { createTransport as createNodeTransport, type Transport } from 'nodemailer'

import { runtime } from '../runtime'

// The PDS renders and compiles its regular templates, including a text
// alternative. Deliver the resulting MIME with the native Workers binding.
const bindingTransport: Transport<EmailSendResult | undefined> = {
  name: 'Cloudflare Email Service',
  version: '1',
  send(mail, done) {
    const deliver = async () => {
      const binding = runtime().env.EMAIL
      if (!binding) throw new Error('Bind EMAIL to Cloudflare Email Service')
      const { from, to } = mail.message.getEnvelope()
      if (!from || to.length !== 1) throw new Error('Expected one sender and one recipient')
      const raw = Readable.toWeb(mail.message.createReadStream()) as unknown as ReadableStream
      return binding.send(new EmailMessage(from, to[0], raw))
    }
    // Binding errors can contain a recipient address. Upstream logs the
    // exception message, so keep that information out of the exception.
    void deliver().then(
      (info) => done(null, info),
      () => done(new Error('Cloudflare Email Service delivery failed'), undefined),
    )
  },
}

export function createTransport(config: string | { jsonTransport: true }) {
  const limits = { disableFileAccess: true, disableUrlAccess: true }
  if (config === 'cloudflare:email') {
    if (!runtime().env.EMAIL) throw new Error('Bind EMAIL to Cloudflare Email Service')
    return createNodeTransport({ ...bindingTransport }, limits)
  }
  if (typeof config !== 'string') return createNodeTransport({ ...config, ...limits })
  // A deliberately retained SMTP relay must be a direct mail socket.
  // Nodemailer otherwise accepts alternate transports via query parameters.
  const url = URL.parse(config)
  if (
    !url?.hostname ||
    !/^smtps?:\/\//i.test(config) ||
    [...url.searchParams.keys()].some((key) =>
      /^(proxy|sendmail|jsonTransport|streamTransport|SES|url)$/i.test(key),
    )
  ) {
    throw new Error('Expected a direct SMTP or SMTPS submission URL')
  }
  return createNodeTransport(config, limits)
}

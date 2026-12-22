import addressParser from 'nodemailer/lib/addressparser/index.js'

// Use the same parser as the PDS mail transport. A display name may contain
// punctuation, but the Cloudflare binding needs one bare envelope address.
export function senderAddresses(vars: Record<string, unknown> = {}): string[] {
  const senders = new Set<string>()
  for (const key of ['PDS_EMAIL_FROM_ADDRESS', 'PDS_MODERATION_EMAIL_ADDRESS']) {
    const value = vars[key]
    if (value === undefined) continue
    const invalid = new Error('Expected one valid sender for ' + key)
    if (typeof value !== 'string' || /[\r\n\0]/.test(value)) throw invalid
    const list = addressParser(value)
    if (list.length !== 1 || !('address' in list[0])) throw invalid
    const { address } = list[0]
    if (
      !/^[^<>\s,;@]+@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]+$/i.test(address)
    ) {
      throw invalid
    }
    senders.add(address)
  }
  return [...senders]
}

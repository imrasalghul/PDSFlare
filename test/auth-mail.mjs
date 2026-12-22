import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { senderAddresses } from '../scripts/senders.ts'
import { plcFixture } from './client.mjs'
import { testBindings, worker } from './worker.mjs'

// Miniflare materializes its local send_email messages in waitUntil. Read
// only this test's temporary outbox and discard it when workerd stops.
export async function withMail(t, overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pds-mail-'))
  const plc = plcFixture()
  const bindings = testBindings({
    PDS_EMAIL_FROM_ADDRESS: 'accounts@fixture.test',
    PDS_LOCAL_DIAGNOSTICS: 'false',
    ...overrides,
  })
  const mf = worker(bindings, {
    email: {
      send_email: [{ name: 'EMAIL', allowed_sender_addresses: senderAddresses(bindings) }],
    },
    resourceTmpPath: dir,
    outboundService: plc.outboundService,
  })
  t.after(async () => {
    await mf.dispose()
    await rm(dir, { recursive: true, force: true })
  })
  const consumed = new Set()
  async function code(purpose, email) {
    const subject = new RegExp(
      '^Subject: Your localhost PDS ' + purpose + ' code is ([A-Z0-9-]+)',
      'mi',
    )
    for (let attempt = 0; attempt < 100; attempt++) {
      for (const item of await readdir(dir, { recursive: true, withFileTypes: true })) {
        if (!item.name.endsWith('.eml') || consumed.has(item.name)) continue
        const message = await readFile(join(item.parentPath, item.name), 'utf8')
        const match = message.match(subject)
        if (!match) continue
        // Keep the friendly name in the rendered header even though the
        // binding authorizes the bare envelope address.
        assert.equal(message.match(/^From: (.+)$/im)?.[1], bindings.PDS_EMAIL_FROM_ADDRESS)
        assert.ok(message.includes('To: ' + email + '\r\n'))
        consumed.add(item.name)
        return match[1]
      }
      await sleep(20)
    }
    assert.fail('Missing local message for ' + purpose)
  }
  return { mf, bindings, code, plc }
}

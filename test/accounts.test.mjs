import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { decode } from '@atproto/lex-cbor'
import { verifyJwt } from '@atproto/xrpc-server'
import { withMail } from './auth-mail.mjs'
import { ok, plcFixture, rpc, signup } from './client.mjs'
import { native } from './native.mjs'
import { testBindings, worker } from './worker.mjs'

const admin = 'com.atproto.admin.'
const server = 'com.atproto.server.'
const identity = 'com.atproto.identity.'
const sync = 'com.atproto.sync.'

// Run the same assertions against the installed PDS and the deployed code
// path. Separate PLC directories ensure every operation is signed and applied.
async function both(t, scenario, appView = false) {
  for (const target of ['native', 'worker']) {
    await t.test(target, async (t) => {
      const dir = await mkdtemp(join(tmpdir(), 'pds-accounts-'))
      const plc = plcFixture()
      const bindings = testBindings({
        PDS_LOCAL_DIAGNOSTICS: 'false',
        ...(appView && {
          PDS_BSKY_APP_VIEW_URL: 'https://view.test',
          PDS_BSKY_APP_VIEW_DID: 'did:web:view.test',
        }),
      })
      const mf =
        target === 'native'
          ? await native(
              dir,
              bindings,
              plc,
              appView
                ? { bskyAppViewUrl: 'https://view.test', bskyAppViewDid: 'did:web:view.test' }
                : {},
            )
          : worker(bindings, { outboundService: plc.outboundService })
      t.after(async () => {
        await mf.dispose()
        await rm(dir, { recursive: true, force: true })
      })
      await scenario(mf, bindings, plc)
    })
  }
}

test('admin invite issuance, use, pagination, disabling and account edits', (t) =>
  both(t, async (mf, b) => {
    const user = await signup(mf, b)
    const { did, accessJwt: token } = user
    const get = (name, params) => ok(rpc(mf, admin + name, { admin: b.PDS_ADMIN_PASSWORD, params }))
    const post = (name, body) => ok(rpc(mf, admin + name, { admin: b.PDS_ADMIN_PASSWORD, body }))
    const invite = await ok(
      rpc(mf, server + 'createInviteCodes', {
        admin: b.PDS_ADMIN_PASSWORD,
        body: { forAccounts: [did], codeCount: 2, useCount: 1 },
      }),
    )
    const [first, second] = invite.codes[0].codes
    const codes = () =>
      ok(
        rpc(mf, server + 'getAccountInviteCodes', {
          token,
          params: { includeUsed: false, createAvailable: false },
        }),
      )
    assert.deepEqual((await codes()).codes.map((c) => c.code).sort(), [first, second].sort())
    const invited = await ok(
      rpc(mf, server + 'createAccount', {
        body: {
          inviteCode: first,
          handle: 'sydney.test',
          email: 'sydney@example.com',
          password: randomUUID(),
        },
      }),
    )
    assert.deepEqual(
      (await codes()).codes.map((c) => c.code),
      [second],
    )
    const owner = await get('getAccountInfo', { did })
    const batch = await get('getAccountInfos', { dids: [did, invited.did] })
    assert.deepEqual(
      batch.infos.find((info) => info.did === did),
      owner,
    )
    assert.equal(batch.infos.find((info) => info.did === invited.did).invitedBy.code, first)
    for (const sort of ['recent', 'usage']) {
      const page = await get('getInviteCodes', { sort, limit: 1 })
      assert.equal(page.codes.length, 1)
      const rest = await get('getInviteCodes', { sort, cursor: page.cursor })
      assert.equal(new Set([...page.codes, ...rest.codes].map((item) => item.code)).size, 3)
    }
    await post('disableInviteCodes', { codes: [second] })
    assert.deepEqual(await codes(), { codes: [] })
    await post('disableAccountInvites', { account: did, note: 'test' })
    assert.equal((await get('getAccountInfo', { did })).invitesDisabled, true)
    await post('enableAccountInvites', { account: did })
    assert.equal((await get('getAccountInfo', { did })).invitesDisabled, false)
    const email = 'updated@example.com'
    const password = randomUUID()
    await post('updateAccountEmail', { account: did, email })
    await post('updateAccountPassword', { did, password })
    await post('updateAccountHandle', { did, handle: 'updated.test' })
    const login = await ok(
      rpc(mf, server + 'createSession', { body: { identifier: email, password } }),
    )
    assert.equal(login.did, did)
    assert.equal(login.handle, 'updated.test')
  }))

test('record and repo takedown, restoration, account deactivation, reactivation and admin deletion', (t) =>
  both(t, async (mf, b) => {
    const { did, accessJwt: token } = await signup(mf, b)
    const status = () => ok(rpc(mf, sync + 'getRepoStatus', { params: { did } }))
    const check = () => ok(rpc(mf, server + 'checkAccountStatus', { token }))
    const collection = 'app.bsky.feed.post'
    const { uri, cid } = await ok(
      rpc(mf, 'com.atproto.repo.createRecord', {
        token,
        body: {
          repo: did,
          collection,
          record: { $type: collection, text: 'A new record', createdAt: new Date().toISOString() },
        },
      }),
    )
    const actor = { $type: 'com.atproto.admin.defs#repoRef', did }
    const record = { $type: 'com.atproto.repo.strongRef', uri, cid }
    const account = await check()
    assert.equal(account.indexedRecords, 1)
    assert.equal(account.validDid, true)
    assert.equal((await status()).rev, account.repoRev)
    async function moderate(subject, applied) {
      const takedown = applied ? { applied, ref: 'fixture' } : { applied }
      await ok(
        rpc(mf, admin + 'updateSubjectStatus', {
          admin: b.PDS_ADMIN_PASSWORD,
          body: { subject, takedown },
        }),
      )
      const state = await ok(
        rpc(mf, admin + 'getSubjectStatus', {
          admin: b.PDS_ADMIN_PASSWORD,
          params: subject === actor ? { did } : { uri },
        }),
      )
      assert.deepEqual(state.subject, subject)
      assert.deepEqual(state.takedown, takedown)
    }
    await moderate(record, true)
    await moderate(record, false)
    await moderate(actor, true)
    assert.equal((await status()).status, 'takendown')
    await moderate(actor, false)
    assert.equal((await status()).active, true)
    await ok(rpc(mf, server + 'deactivateAccount', { token, body: {} }))
    assert.equal((await status()).status, 'deactivated')
    assert.equal((await check()).activated, false)
    const denied = await rpc(mf, sync + 'getLatestCommit', { params: { did } })
    assert.equal((await denied.json()).error, 'RepoDeactivated')
    await ok(rpc(mf, server + 'activateAccount', { token, method: 'POST' }))
    assert.equal((await check()).activated, true)
    await moderate(actor, true)
    await ok(rpc(mf, admin + 'deleteAccount', { admin: b.PDS_ADMIN_PASSWORD, body: { did } }))
    const gone = await rpc(mf, sync + 'getRepoStatus', { params: { did } })
    assert.equal((await gone.json()).error, 'RepoNotFound')
  }))

test('AppView preferences retain private details when accessed with an app password', (t) =>
  both(
    t,
    async (mf, b) => {
      const { handle, accessJwt } = await signup(mf, b)
      const get = (token) => ok(rpc(mf, 'app.bsky.actor.getPreferences', { token }))
      const put = (token, preferences) =>
        ok(rpc(mf, 'app.bsky.actor.putPreferences', { token, body: { preferences } }))
      assert.deepEqual(await get(accessJwt), { preferences: [] })
      const details = {
        $type: 'app.bsky.actor.defs#personalDetailsPref',
        birthDate: '1970-03-15T00:00:00.000Z',
      }
      const pref = { $type: 'app.bsky.actor.defs#adultContentPref', enabled: false }
      await put(accessJwt, [details, pref])
      const { password } = await ok(
        rpc(mf, server + 'createAppPassword', { token: accessJwt, body: { name: 'Tablet' } }),
      )
      const login = await ok(
        rpc(mf, server + 'createSession', { body: { identifier: handle, password } }),
      )
      const app = (await get(login.accessJwt)).preferences
      assert.equal(
        app.some((p) => 'birthDate' in p),
        false,
      )
      assert.equal(app.find((p) => p.$type.endsWith('#declaredAgePref')).isOverAge18, true)
      await put(login.accessJwt, [])
      const own = (await get(accessJwt)).preferences
      assert.deepEqual(
        own.find((p) => 'birthDate' in p),
        details,
      )
      assert.ok(!own.some((p) => p.$type === pref.$type))
      await put(accessJwt, [])
      assert.deepEqual(await get(accessJwt), { preferences: [] })
    },
    true,
  ))

test('local send_email supports confirmation, two-factor sign-in, reset, email change and account deletion', async (t) => {
  const { mf, bindings, code } = await withMail(t, {
    PDS_EMAIL_FROM_ADDRESS: 'Example PDS <accounts@fixture.test>',
  })
  const password = randomUUID()
  const { did, handle, accessJwt } = await signup(mf, bindings, 'luna.test', password)
  const email = handle + '@example.com'
  const post = (method, body, token = accessJwt) =>
    ok(rpc(mf, server + method, { token, method: 'POST', body }))
  const get = (token) => ok(rpc(mf, server + 'getSession', { token }))
  assert.equal((await get(accessJwt)).emailConfirmed, false)
  await post('requestEmailConfirmation')
  await post('confirmEmail', { email, token: await code('email confirmation', email) })
  assert.equal((await get(accessJwt)).emailConfirmed, true)
  await post('updateEmail', { email, emailAuthFactor: true })
  const credentials = { identifier: handle, password }
  const challenge = await rpc(mf, server + 'createSession', { body: credentials })
  assert.equal(challenge.status, 401)
  assert.equal((await challenge.json()).error, 'AuthFactorTokenRequired')
  const otp = await code('sign-in', email)
  const login = await ok(
    rpc(mf, server + 'createSession', { body: { ...credentials, authFactorToken: otp } }),
  )
  assert.equal(login.emailAuthFactor, true)
  assert.equal((await post('requestEmailUpdate')).tokenRequired, true)
  await post('updateEmail', {
    email,
    emailAuthFactor: false,
    token: await code('email update', email),
  })
  assert.equal((await get(login.accessJwt)).emailAuthFactor, false)
  const nextEmail = 'luna-alternate@example.com'
  await post('requestEmailUpdate')
  await post('updateEmail', { email: nextEmail, token: await code('email update', email) })
  const changed = await get(accessJwt)
  assert.equal(changed.email, nextEmail)
  assert.equal(changed.emailConfirmed, false)
  await ok(rpc(mf, server + 'requestPasswordReset', { body: { email: nextEmail } }))
  const nextPassword = randomUUID()
  const resetToken = await code('password reset', nextEmail)
  const setPassword = (password) =>
    rpc(mf, server + 'resetPassword', { body: { token: resetToken, password } })
  await ok(setPassword(nextPassword))
  const used = await setPassword(randomUUID())
  assert.equal(used.status, 400)
  await used.text()
  const expired = await rpc(mf, server + 'refreshSession', {
    method: 'POST',
    token: login.refreshJwt,
  })
  assert.equal((await expired.json()).error, 'ExpiredToken')
  const reset = await ok(
    rpc(mf, server + 'createSession', { body: { identifier: handle, password: nextPassword } }),
  )
  assert.equal(reset.did, did)
  const sequencer = (await mf.getDurableObjectNamespace('DB')).getByName('sequencer')
  const events = async () =>
    (
      await sequencer.query([
        {
          sql: 'SELECT did,eventType,event,sequencedAt FROM repo_seq WHERE did = ? ORDER BY seq',
          args: [did],
        },
      ])
    ).rows
  const stale = (await events()).find((event) => event.eventType === 'append')
  assert.ok(stale)
  await post('requestAccountDelete', undefined, reset.accessJwt)
  await ok(
    rpc(mf, server + 'deleteAccount', {
      body: {
        did,
        password: nextPassword,
        token: await code('account deletion', nextEmail),
      },
    }),
  )
  const missing = await rpc(mf, admin + 'getAccountInfo', {
    admin: bindings.PDS_ADMIN_PASSWORD,
    params: { did },
  })
  assert.equal((await missing.json()).error, 'NotFound')
  // A commit queued before the deletion may arrive late from the actor.
  // Delivering it must not recreate the deleted repository in the firehose.
  const deleted = await events()
  assert.equal(deleted.length, 1)
  assert.equal(deleted[0].eventType, 'account')
  assert.deepEqual(decode(new Uint8Array(deleted[0].event)), {
    did,
    active: false,
    status: 'deleted',
  })
  const outboxToken = randomUUID()
  const retry = () =>
    sequencer.append([{ ...stale, event: new Uint8Array(stale.event) }], outboxToken)
  await retry()
  await retry()
  assert.deepEqual(await events(), deleted)
})

test('only one invite claimant succeeds and failed signups leave no PLC identities', (t) =>
  both(t, async (mf, b, plc) => {
    const { code: inviteCode } = await ok(
      rpc(mf, server + 'createInviteCode', {
        admin: b.PDS_ADMIN_PASSWORD,
        body: { useCount: 1 },
      }),
    )
    const results = await Promise.all(
      Array.from({ length: 4 }, async (_, i) => {
        const res = await rpc(mf, server + 'createAccount', {
          body: {
            handle: 'user' + i + '.test',
            email: 'user-' + i + '@example.com',
            password: randomUUID(),
            inviteCode,
          },
        })
        const body = await res.json()
        if (res.status !== 200) {
          assert.equal(body.error, 'InvalidInviteCode')
          return
        }
        return body.did
      }),
    )
    const successes = results.filter(Boolean)
    assert.equal(successes.length, 1)
    assert.deepEqual([...plc.docs.keys()], successes)
  }))

test('handle resolution, signed PLC changes and service JWTs use the local actor and rotation keys', async (t) => {
  const { mf, bindings, code, plc } = await withMail(t)
  const { did, handle, accessJwt: token } = await signup(mf, bindings)
  const resolve = (handle) => ok(rpc(mf, identity + 'resolveHandle', { params: { handle } }))
  assert.equal((await resolve(handle.toUpperCase())).did, did)
  const updated = 'another.test'
  await ok(rpc(mf, identity + 'updateHandle', { token, body: { handle: updated } }))
  assert.equal((await resolve(updated)).did, did)
  const previous = await rpc(mf, identity + 'resolveHandle', { params: { handle } })
  assert.equal((await previous.json()).error, 'HandleNotFound')
  const expected = await ok(rpc(mf, identity + 'getRecommendedDidCredentials', { token }))
  assert.deepEqual(expected.alsoKnownAs, ['at://' + updated])
  assert.deepEqual(expected.verificationMethods, plc.docs.get(did).verificationMethods)
  assert.deepEqual(expected.services, plc.docs.get(did).services)
  await ok(rpc(mf, identity + 'requestPlcOperationSignature', { token, method: 'POST' }))
  const alias = 'https://profile.example.com/'
  const { operation } = await ok(
    rpc(mf, identity + 'signPlcOperation', {
      token,
      body: {
        token: await code('PLC update', handle + '@example.com'),
        alsoKnownAs: [...expected.alsoKnownAs, alias],
      },
    }),
  )
  assert.ok(operation.prev)
  await ok(rpc(mf, identity + 'submitPlcOperation', { token, body: { operation } }))
  assert.deepEqual(plc.docs.get(did).alsoKnownAs, ['at://' + updated, alias])
  const aud = 'did:web:localhost#atproto_pds'
  const lxm = server + 'describeServer'
  const auth = await ok(rpc(mf, server + 'getServiceAuth', { token, params: { aud, lxm } }))
  const payload = await verifyJwt(
    auth.token,
    aud,
    lxm,
    async () => expected.verificationMethods.atproto,
  )
  assert.equal(payload.iss, did)
  assert.equal(payload.aud, aud)
})

test('XRPC rate limiting returns upstream remaining points, policy and retry headers', (t) =>
  both(t, async (mf, b) => {
    const { accessJwt: token } = await signup(mf, b)
    const request = () => rpc(mf, server + 'requestEmailUpdate', { token, method: 'POST' })
    for (let remaining = 4; remaining >= 0; remaining--) {
      const res = await request()
      assert.equal(res.status, 200)
      assert.equal(res.headers.get('ratelimit-remaining'), String(remaining))
      assert.equal((await res.json()).tokenRequired, false)
    }
    const blocked = await request()
    assert.equal(blocked.status, 429)
    assert.equal((await blocked.json()).error, 'RateLimitExceeded')
    assert.equal(blocked.headers.get('ratelimit-policy'), '5;w=3600')
    assert.equal(blocked.headers.get('ratelimit-remaining'), '0')
    const retry = Number(blocked.headers.get('retry-after'))
    assert.ok(retry > 0 && retry <= 3600)
  }))

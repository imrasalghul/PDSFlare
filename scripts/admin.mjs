import { randomBytes, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { isValidDid, isValidHandle } from '@atproto/syntax'

const usage = `npm run admin -- COMMAND [--secrets FILE]
  account list
  account create --handle HANDLE --email EMAIL [--password-stdin | --out FILE]
  account reset-password DID --yes [--password-stdin | --out FILE]
  account takedown DID [--reverse] --yes
  account untakedown DID --yes
  account delete DID --yes
  create-invites [--count N] [--use-count N] [--out FILE]
  request-crawl [RELAY,...]

Set PDS_ORIGIN and supply PDS_ADMIN_PASSWORD by environment or --secrets.
Generated passwords and invitation codes go to new, private files.
The default output directory is .pdsflare/admin. Crawl uses PDS_CRAWLERS
when no relay is supplied and never sends credentials.`

// Report only known, locally generated diagnostics. A remote message, URL,
// parser failure or bad option could otherwise echo credentials to a log.
class AdminError extends Error {}
function check(value, message = usage) {
  if (!value) throw new AdminError(message)
}

function parse(args) {
  const string = { type: 'string' }
  const bool = { type: 'boolean' }
  let parsed
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      tokens: true,
      options: {
        secrets: string,
        handle: string,
        email: string,
        out: string,
        count: string,
        'use-count': string,
        'password-stdin': bool,
        reverse: bool,
        yes: bool,
        help: bool,
      },
    })
  } catch {
    throw new AdminError(usage)
  }
  const { values: flags, positionals, tokens } = parsed
  if (flags.help || positionals[0] === 'help') return { command: 'help' }
  check(tokens.filter((token) => token.kind === 'option').length === Object.keys(flags).length)
  let command = positionals.shift()
  if (command === 'account') {
    command = positionals.shift()
    check(
      ['list', 'create', 'delete', 'reset-password', 'takedown', 'untakedown', 'reverse'].includes(
        command,
      ),
    )
  } else {
    check(['create-invites', 'create-invite-code', 'request-crawl'].includes(command))
  }
  const allowed = (options) => {
    check(Object.keys(flags).every((name) => name === 'secrets' || options.includes(name)))
    if (flags.secrets !== undefined) check(flags.secrets)
    if (flags.out !== undefined) check(flags.out && !flags['password-stdin'])
  }
  if (command === 'request-crawl') {
    allowed([])
    check(positionals.length <= 1)
    return { command, relays: positionals[0] }
  }
  if (command === 'create-invites' || command === 'create-invite-code') {
    allowed(['out', 'count', 'use-count'])
    check(positionals.length === 0)
    const positive = (s = '1') => {
      check(/^[1-9]\d*$/.test(s) && Number.isSafeInteger(+s), 'Expected a positive integer')
      return +s
    }
    return {
      command: 'create-invites',
      count: positive(flags.count),
      uses: positive(flags['use-count']),
      flags,
    }
  }
  if (command === 'list') {
    allowed([])
    check(positionals.length === 0)
    return { command, flags }
  }
  if (command === 'create') {
    allowed(['handle', 'email', 'password-stdin', 'out'])
    check(!positionals.length || (positionals.length === 2 && !flags.handle && !flags.email))
    const email = flags.email ?? positionals[0]
    const handle = flags.handle ?? positionals[1]
    check(
      handle && isValidHandle(handle) && email && /^[^\s@]+@[^\s@]+$/.test(email),
      'Supply a valid handle and email address',
    )
    return { command, flags, email, handle }
  }
  allowed(
    command === 'reset-password'
      ? ['yes', 'password-stdin', 'out']
      : command === 'takedown'
        ? ['yes', 'reverse']
        : ['yes'],
  )
  const [did] = positionals
  check(positionals.length === 1 && isValidDid(did), 'Supply one account DID')
  check(flags.yes, 'Review the DID and confirm this account change with --yes')
  if (command === 'reverse' || flags.reverse) command = 'untakedown'
  return { command, flags, did }
}

function origin(value) {
  const url = URL.parse(value)
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url?.hostname)
  check(
    url &&
      /^https?:\/\/[^/?#@\\\s]+\/?$/i.test(value) &&
      url.href === url.origin + '/' &&
      (url.protocol === 'https:' || loopback),
    'Expected a bare HTTPS origin or loopback HTTP origin',
  )
  return url
}

async function adminPassword(path, env) {
  let password
  if (path) {
    try {
      const file = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      )
      try {
        const stat = await file.stat()
        check(
          stat.isFile() &&
            stat.uid === process.getuid() &&
            stat.nlink === 1 &&
            !(stat.mode & 0o077) &&
            stat.size <= 65536,
        )
        password = JSON.parse(await file.readFile('utf8')).PDS_ADMIN_PASSWORD
      } finally {
        await file.close()
      }
    } catch {
      throw new AdminError('Expected an owner-only JSON secrets file without links')
    }
  } else {
    password = env.PDS_ADMIN_PASSWORD
  }
  check(
    typeof password === 'string' && password && !/[\r\n\0]/.test(password),
    'Set PDS_ADMIN_PASSWORD',
  )
  return password
}

async function readPassword(input) {
  check(!input.isTTY, 'Pipe the new password from a password manager or protected file')
  const parts = []
  let size = 0
  for await (const part of input) {
    size += Buffer.byteLength(part)
    check(size <= 1026, 'New password is too long')
    parts.push(Buffer.from(part))
  }
  const password = new TextDecoder('utf-8', { fatal: true })
    .decode(Buffer.concat(parts))
    .replace(/\r?\n$/, '')
  check(
    password.length && password.length <= 256 && !/[\0\r\n]/.test(password),
    'Expected one password line',
  )
  return password
}

async function output(path, kind) {
  if (!path) {
    for (const dir of ['.pdsflare', '.pdsflare/admin']) {
      await mkdir(dir, { mode: 0o700 }).catch((error) => {
        if (error.code !== 'EEXIST') throw error
      })
      const stat = await lstat(dir)
      check(
        stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077),
        'The default output directory must be private and owned by you',
      )
    }
    path = join('.pdsflare', 'admin', kind + '-' + randomUUID() + '.jsonl')
  }
  const file = await open(path, 'wx', 0o600).catch(() => {
    throw new AdminError('Choose a new, writable --out file. Existing files are never replaced.')
  })
  return {
    path,
    async append(entries) {
      await file.writeFile(entries.map((entry) => JSON.stringify(entry) + '\n').join(''))
      await file.sync()
    },
    [Symbol.asyncDispose]: () => file.close(),
  }
}

function client(base, send, password) {
  return async (method, { body, query, auth = false, discard = false } = {}) => {
    const endpoint = new URL('/xrpc/com.atproto.' + method, base)
    for (const [name, value] of Object.entries(query ?? {})) {
      for (const item of [].concat(value)) endpoint.searchParams.append(name, item)
    }
    const headers = new Headers()
    if (auth)
      headers.set('authorization', 'Basic ' + Buffer.from('admin:' + password).toString('base64'))
    if (body) headers.set('content-type', 'application/json')
    let response
    try {
      response = await send(endpoint.href, {
        method: body ? 'POST' : 'GET',
        headers,
        body: body && JSON.stringify(body),
        redirect: 'error',
        credentials: 'omit',
        signal: AbortSignal.timeout(30_000),
      })
    } catch {
      throw new AdminError(method + ' failed or redirected. Verify the outcome before retrying.')
    }
    if (!response.ok || discard) {
      await response.body?.cancel().catch(() => {})
      check(response.ok, method + ' returned HTTP ' + response.status)
      return
    }
    try {
      return await response.json()
    } catch {
      throw new AdminError(method + ' returned invalid JSON. Verify the outcome before retrying.')
    }
  }
}

async function accounts(call) {
  const rows = []
  const cursors = new Set()
  let cursor
  do {
    const page = await call('sync.listRepos', { query: { limit: 50, ...(cursor && { cursor }) } })
    const dids = page.repos.map((repo) => repo.did)
    if (!dids.length) break
    check(dids.length <= 50 && dids.every((did) => isValidDid(did)), 'Unexpected repository page')
    const { infos } = await call('admin.getAccountInfos', { auth: true, query: { dids } })
    const byDid = new Map(infos.map((info) => [info.did, info]))
    for (const { did, active, status } of page.repos) {
      const info = byDid.get(did)
      // A concurrent deletion can remove an account between the two reads.
      if (!info) continue
      check(
        typeof info.handle === 'string' &&
          (info.email === undefined || typeof info.email === 'string') &&
          (active === undefined || typeof active === 'boolean') &&
          (status === undefined || typeof status === 'string'),
        'Unexpected account response',
      )
      rows.push({ did, handle: info.handle, email: info.email, active, status })
    }
    cursor = page.cursor
    check(!cursors.has(cursor), 'The server repeated a repository cursor')
    cursors.add(cursor)
  } while (cursor)
  return { accounts: rows }
}

async function issueInvites(call, { count, uses, flags }) {
  await using file = await output(flags.out, 'invites')
  // Six SQLite parameters per invite. Persist each completed batch separately.
  for (let remaining = count; remaining > 0; ) {
    const codeCount = Math.min(16, remaining)
    const result = await call('server.createInviteCodes', {
      auth: true,
      body: { codeCount, useCount: uses },
    })
    const codes = result.codes.find((group) => group.account === 'admin')?.codes
    check(codes?.length === codeCount, 'The server returned an unexpected number of invitations')
    await file.append(codes.map((code) => ({ code, useCount: uses })))
    remaining -= codeCount
  }
  return { count, useCount: uses, inviteFile: file.path }
}

async function setPassword(call, { command, handle, email, flags, did }, input) {
  const password = flags['password-stdin']
    ? await readPassword(input)
    : randomBytes(24).toString('base64url')
  await using file = flags['password-stdin'] ? undefined : await output(flags.out, 'password')
  // Persist generated credentials before changing the account remotely.
  await file?.append([{ ...(did ? { did } : { handle }), password }])
  if (command === 'reset-password') {
    await call('admin.updateAccountPassword', {
      auth: true,
      body: { did, password },
      discard: true,
    })
    return { did, passwordFile: file?.path }
  }
  const { code } = await call('server.createInviteCode', { auth: true, body: { useCount: 1 } })
  check(typeof code === 'string' && code.length, 'Invalid invitation response')
  let account
  try {
    account = await call('server.createAccount', {
      body: { email, handle, password, inviteCode: code },
    })
  } catch (error) {
    // Retire only the one-use invitation generated for this attempt.
    await call('admin.disableInviteCodes', {
      auth: true,
      body: { codes: [code] },
      discard: true,
    }).catch(() => {
      throw new AdminError('Account creation failed. Check the account and its outstanding invite.')
    })
    throw error
  }
  check(isValidDid(account.did), 'Invalid account response. Verify the account before retrying.')
  return { did: account.did, handle, passwordFile: file?.path }
}

export async function runAdmin(
  args,
  { env = process.env, send = fetch, input = process.stdin } = {},
) {
  const opts = parse(args)
  const { command, flags, did } = opts
  if (command === 'help') return usage
  check(env.PDS_ORIGIN, 'Set PDS_ORIGIN')
  const pds = origin(env.PDS_ORIGIN)
  if (command === 'request-crawl') {
    const targets = opts.relays ?? env.PDS_CRAWLERS
    check(targets, 'Supply a relay hostname or set PDS_CRAWLERS')
    const relays = targets.split(',').map((value) => {
      const host = value.trim()
      return origin(host.includes('://') ? host : 'https://' + host)
    })
    for (const relay of relays) {
      await client(relay, send)('sync.requestCrawl', {
        body: { hostname: pds.hostname },
        discard: true,
      })
    }
    return { hostname: pds.hostname, relays: relays.map((relay) => relay.origin) }
  }
  const call = client(pds, send, await adminPassword(flags.secrets, env))
  if (command === 'list') return accounts(call)
  if (command === 'create-invites') return issueInvites(call, opts)
  if (did) {
    const info = await call('admin.getAccountInfo', { auth: true, query: { did } })
    check(info.did === did, 'Account DID mismatch')
  }
  if (command === 'create' || command === 'reset-password') return setPassword(call, opts, input)
  if (command === 'delete') {
    await call('admin.deleteAccount', { auth: true, body: { did }, discard: true })
    return { did, deleted: true }
  }
  const applied = command === 'takedown'
  const subject = { $type: 'com.atproto.admin.defs#repoRef', did }
  const takedown = applied ? { applied, ref: String(Math.floor(Date.now() / 1000)) } : { applied }
  await call('admin.updateSubjectStatus', {
    auth: true,
    body: { subject, takedown },
    discard: true,
  })
  return { did, takenDown: applied }
}

if (import.meta.main) {
  process.umask(0o077)
  try {
    const result = await runAdmin(process.argv.slice(2))
    console.log(typeof result === 'string' ? result : JSON.stringify(result))
  } catch (error) {
    console.error(
      error instanceof AdminError
        ? error.message
        : 'Operator command failed. Verify the outcome before retrying.',
    )
    process.exitCode = 1
  }
}

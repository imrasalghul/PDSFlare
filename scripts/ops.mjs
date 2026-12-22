import { readFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { isDidString } from '@atproto/lex-schema'

// Retain the upstream key publication, repo signing, indexing and recovery
// algorithms. Replace host file deletion, terminal I/O and progress reporting.
export function opsPlugin() {
  return {
    name: 'pds-operator-scripts',
    setup(build) {
      const filter =
        /[/\\]@atproto[/\\]pds[/\\]dist[/\\]scripts[/\\](?:rotate-keys|rebuild-repo|sequencer-recovery[/\\]recoverer)\.js$/
      build.onLoad({ filter }, async ({ path }) => {
        let contents = await readFile(path, 'utf8')
        const replace = (pattern, replacement) => {
          if (!pattern.test(contents))
            throw new Error('Review upstream operator adapter for ' + path)
          contents = contents.replace(pattern, () => replacement)
        }
        if (path.endsWith('rotate-keys.js')) {
          replace(
            /const rotateKeysForRepos = async \(ctx, dids, concurrency, onSuccess\)/,
            'export const rotateKeysForRepos = async (ctx, dids, concurrency, onSuccess, onFailure)',
          )
          for (const stage of [
            'update key',
            'write new commit',
            'sequence new identity evt',
            'sequence',
          ]) {
            replace(
              new RegExp('console.error\\(`failed to ' + stage + ' for [^;]+;'),
              `onFailure?.(did, '${stage}');`,
            )
          }
          replace(/console\.log\([^;]*\);/g, '')
        } else if (path.endsWith('rebuild-repo.js')) {
          replace(/import readline from 'node:readline\/promises';/, '')
          replace(
            /const promptContinue = async \(\) => \{[\s\S]*?\n\};/,
            'const promptContinue = async () => false;',
          )
        } else {
          const runtime = fileURLToPath(new URL('../src/runtime.ts', import.meta.url))
          replace(
            /import \{ rmIfExists \} from '@atproto\/common';/,
            `import { runtime } from ${JSON.stringify(runtime)};`,
          )
          // Upstream removes the actor directory only. Blobs remain in the
          // external blob store. ActorStore.destroy would delete those too.
          replace(
            /await rmIfExists\(directory, true\);/,
            'await runtime().env.DB.getByName(directory).deleteActor();',
          )
          // Recovery metadata survives subsequent runs in the same sequencer.
          // Each newly generated keypair requires publication, even for a DID
          // whose keys were already published in a previous recovery.
          replace(
            /published: 0,\s*\}\)\s*\.onConflict\(\(oc\) => oc\.doNothing\(\)\)/,
            "published: 0 }).onConflict((oc) => oc.column('did').doUpdateSet({ published: 0 }))",
          )
        }
        return { contents }
      })
    },
  }
}

const usage = `Usage: node scripts/ops.mjs COMMAND [ARGS...]
  publish-identity DID [...]
  publish-identity-file FILE [DELAY_MS]
  rebuild-repo DID --yes
  rotate-keys DID [...] --yes
  rotate-keys-file FILE [CONCURRENCY] --yes
  sequencer-recovery [AFTER_CURSOR [CONCURRENCY]] --yes
  recovery-repair-repos --yes
  rotate-keys-recovery [CONCURRENCY] --yes

Set PDS_ORIGIN and PDS_MAINTENANCE_SECRET. The target Worker must be in ops mode.
Back up before maintenance. Recovery can delete actors and replace lost keys.`

function number(value, min, max) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(+value) || +value < min || +value > max) {
    throw new Error(`Expected an integer between ${min} and ${max}`)
  }
  return +value
}

function endpoint(env) {
  const url = new URL(env.PDS_ORIGIN)
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new Error('PDS_ORIGIN requires HTTPS outside loopback')
  }
  if (url.href !== url.origin + '/')
    throw new Error('PDS_ORIGIN must be an origin without credentials or path')
  if (!/^[0-9a-f]{64}$/.test(env.PDS_MAINTENANCE_SECRET)) {
    throw new Error('Expected PDS_MAINTENANCE_SECRET to contain 64 lowercase hex characters')
  }
  return new URL('/_pdsflare/ops', url)
}

export async function runOps(
  argv,
  { env = process.env, send = fetch, report = (value) => console.log(JSON.stringify(value)) } = {},
) {
  const [command, ...rest] = argv
  if (command === '--help') return console.log(usage)
  const publish = command === 'publish-identity' || command === 'publish-identity-file'
  const rotate = command === 'rotate-keys' || command === 'rotate-keys-file'
  const recover = ['sequencer-recovery', 'recovery-repair-repos', 'rotate-keys-recovery'].includes(
    command,
  )
  if (!publish && !rotate && !recover && command !== 'rebuild-repo') throw new Error(usage)
  const args = rest.filter((arg) => arg !== '--yes')
  if (!publish && args.length === rest.length) {
    throw new Error('Back up first and confirm the maintenance operation with --yes')
  }
  const url = endpoint(env)
  const base = publish ? { command } : { command, confirm: true }
  let errors = 0
  async function request(params) {
    const res = await send(url.href, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + env.PDS_MAINTENANCE_SECRET,
      },
      body: JSON.stringify({ ...base, ...params }),
    })
    if (!res.ok)
      throw new Error(
        `Operator request failed with HTTP ${res.status}. Check maintenance mode and the last completed batch.`,
      )
    const result = await res.json()
    errors += result.failed?.length ?? 0
    report(result)
    return result
  }

  if (recover) {
    const replay = command === 'sequencer-recovery'
    const repair = command === 'recovery-repair-repos'
    if (args.length > (repair ? 0 : replay ? 2 : 1)) throw new Error(usage)
    const concurrency = number(args[replay ? 1 : 0] ?? '10', 1, 25)
    let cursor = replay ? number(args[0] ?? '0', 0, Number.MAX_SAFE_INTEGER) : undefined
    let after
    for (;;) {
      const result = await request(repair ? {} : { cursor, concurrency, after })
      if (result.done === true) break
      if (result.done !== false) throw new Error('Invalid recovery response')
      if (replay) {
        if (!Number.isSafeInteger(result.cursor) || result.cursor <= cursor)
          throw new Error('Recovery did not advance')
        cursor = result.cursor
      } else if (!repair) {
        if (!isDidString(result.after) || (after && result.after <= after))
          throw new Error('Rotation did not advance')
        after = result.after
      }
    }
  } else {
    const file = command.endsWith('-file')
    if (!args.length || (file && args.length > 2)) throw new Error(usage)
    let dids = file
      ? (await readFile(args[0], 'utf8'))
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
      : args
    if (command === 'rotate-keys-file') dids = dids.filter((did) => did.startsWith('did:plc:'))
    if (!dids.length || dids.some((did) => !isDidString(did) || did.length > 2048)) {
      throw new Error('Expected at least one DID and only valid DIDs')
    }
    if (rotate && !dids.every((did) => did.startsWith('did:plc:')))
      throw new Error('Rotation requires did:plc')
    if (command === 'rebuild-repo') {
      if (dids.length !== 1) throw new Error(usage)
      await request({ did: dids[0] })
    } else {
      const delay = file && publish ? number(args[1] ?? '5', 0, 2_147_483_647) : 0
      const concurrency = rotate ? (file ? number(args[1] ?? '25', 1, 25) : 10) : undefined
      const size = delay ? 1 : 25
      for (let i = 0; i < dids.length; i += size) {
        if (i && delay) await sleep(delay)
        await request({ dids: dids.slice(i, i + size), concurrency })
      }
    }
  }
  if (errors)
    throw new Error(
      `Maintenance reported ${errors} failure(s). Inspect the reported DIDs and stages.`,
    )
}

if (import.meta.main) {
  runOps(process.argv.slice(2)).catch((err) => {
    console.error(err.message)
    process.exitCode = 1
  })
}

import { resolve } from 'node:path'
import { parseArgs, parseEnv } from 'node:util'
import { readFile } from 'node:fs/promises'
import { snapshot } from './migration/source.mjs'
import { summary, restore } from './migration/import.mjs'
import { backup } from './migration/backup.mjs'
import { connect } from './migration/client.mjs'
import { profile } from './phase.mjs'

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { profile: { type: 'string' }, 'previous-signers': { type: 'string' } },
  })
  const [mode, dir, settings, ...extra] = positionals
  if (!dir || extra.length || !['check', 'import', 'backup'].includes(mode))
    throw new Error(
      'Usage: npm run migrate -- check|import|backup DIRECTORY [native-pds.env] [--profile DIRECTORY] [--previous-signers FILE]',
    )
  const root = resolve(dir)
  const signers = values['previous-signers']
  const options = signers ? { previousSigners: JSON.parse(await readFile(signers, 'utf8')) } : {}
  if (mode === 'check') return snapshot(root, summary, options)
  if (!process.env.PDS_ORIGIN) throw new Error('Set PDS_ORIGIN to the maintenance Worker origin')
  let env = process.env
  if (values.profile) {
    const { settings: target, secrets } = await profile(values.profile)
    if (target.vars.PDS_MAINTENANCE_MODE !== mode)
      throw new Error('Wrong maintenance profile for ' + mode)
    env = { ...target.vars, ...secrets, PDS_HOSTNAME: target.hostname }
  }
  // With a source file, check its original settings independently of the
  // deployment profile. In particular an omitted DPoP secret stays omitted.
  if (settings)
    env = {
      ...parseEnv(await readFile(settings, 'utf8')),
      PDS_MAINTENANCE_SECRET: env.PDS_MAINTENANCE_SECRET,
    }
  const send = await connect(process.env.PDS_ORIGIN, env, mode)
  return mode === 'backup'
    ? backup(root, send, options)
    : snapshot(root, (s) => restore(s, send), options)
}
process.umask(0o077)
try {
  console.log(await main())
} catch (err) {
  console.error(err.message)
  process.exitCode = 1
}

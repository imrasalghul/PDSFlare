// Derive a deployment for the next phase of a move. No network operations,
// no in-place secret edits, and no regeneration of persistent identity keys.
import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { routes, writePair } from './configure.mjs'

const usage =
  'npm run phase -- serve|backup|ops --from DIRECTORY --out NEW_DIRECTORY [--canonical | --route HOST/* ...]'
export async function profile(dir) {
  const file = await open(
    join(dir, '.secrets.json'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const stat = await file.stat()
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid() ||
      stat.nlink !== 1 ||
      stat.mode & 0o077 ||
      stat.size > 65536
    )
      throw new Error('Expected a private, owner-only secrets file')
    let settings, secrets
    try {
      settings = JSON.parse(await readFile(join(dir, '.deployment.json'), 'utf8'))
      secrets = JSON.parse(await file.readFile('utf8'))
    } catch {
      throw new Error('Unreadable deployment configuration')
    }
    const required = [
      'PDS_JWT_SECRET',
      'PDS_ADMIN_PASSWORD',
      'PDS_KEY_ENCRYPTION_SECRET',
      ...settings.secrets,
    ]
    if (!settings.vars.PDS_PLC_ROTATION_KEY_KMS_KEY_ID)
      required.push('PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX')
    if (settings.vars.PDS_MAINTENANCE_MODE) required.push('PDS_MAINTENANCE_SECRET')
    if (
      !settings.worker ||
      !settings.hostname ||
      !settings.bucket ||
      !settings.routes.length ||
      required.some(
        (name) =>
          !Object.hasOwn(secrets, name) || typeof secrets[name] !== 'string' || !secrets[name],
      )
    )
      throw new Error('Incomplete deployment profile')
    return { settings, secrets }
  } finally {
    await file.close()
  }
}

export async function phase(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      from: { type: 'string' },
      out: { type: 'string' },
      canonical: { type: 'boolean' },
      route: { type: 'string', multiple: true },
    },
  })
  const [mode] = positionals
  if (
    !['serve', 'backup', 'ops'].includes(mode) ||
    positionals.length !== 1 ||
    !values.from ||
    !values.out ||
    (values.canonical && values.route)
  )
    throw new Error(usage)
  const { settings, secrets } = await profile(values.from)
  const vars = settings.vars
  if (
    mode === 'serve' &&
    vars.PDS_MAINTENANCE_MODE === 'import' &&
    !values.canonical &&
    !values.route
  )
    throw new Error('Select --canonical or specify the serving routes with --route')
  if (values.canonical || values.route)
    settings.routes = routes({ ...vars, PDS_HOSTNAME: settings.hostname }, values.route)
  settings.secrets = settings.secrets.filter((n) => n !== 'PDS_MAINTENANCE_SECRET')
  if (mode === 'serve') {
    delete vars.PDS_MAINTENANCE_MODE
    delete secrets.PDS_MAINTENANCE_SECRET
  } else {
    vars.PDS_MAINTENANCE_MODE = mode
    secrets.PDS_MAINTENANCE_SECRET = randomBytes(32).toString('hex')
  }
  await writePair(values.out, settings, secrets)
  return { worker: settings.worker, bucket: settings.bucket, mode, routes: settings.routes }
}
if (import.meta.main) {
  try {
    console.log(await phase(process.argv.slice(2)))
  } catch (err) {
    console.error(err.message)
    process.exitCode = 1
  }
}

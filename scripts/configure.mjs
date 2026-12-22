import { randomBytes } from 'node:crypto'
import { mkdir, open, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs, parseEnv } from 'node:util'
import { secp256k1 } from '@noble/curves/secp256k1'
import { isValidDid } from '@atproto/syntax'
import { senderAddresses } from './senders.ts'

const usage = [
  'npm run configure -- fresh --hostname HOST [options]',
  'npm run configure -- import --env FILE [--keep-smtp] [options]',
  '  --email SENDER            account mail sender',
  '  --moderation-email SENDER moderation mail sender',
  '  --worker NAME             default pdsflare',
  '  --bucket NAME             default WORKER-blobs',
  '  --route HOST/*            replace all default routes, repeatable',
  '  --zone-limit BYTES        single-request cap, default 100000000',
  '  --out DIRECTORY           default current directory',
  'Creates .deployment.json and .secrets.json locally. Never overwrites files.',
].join('\n')

// This allowlist mirrors @atproto/pds readEnv(). A new upstream variable must
// be classified before it can reach the public build or a secret binding.
const names = (list) =>
  list
    .trim()
    .split(/\s+/)
    .map((name) => 'PDS_' + name)
const publicNames = names(
  'SERVICE_DID SERVICE_NAME VERSION HOME_URL LOGO_URL PRIVACY_POLICY_URL SUPPORT_URL TERMS_OF_SERVICE_URL ' +
    'CONTACT_EMAIL_ADDRESS HCAPTCHA_SITE_KEY OAUTH_TRUSTED_CLIENTS PRIMARY_COLOR ERROR_COLOR WARNING_COLOR ' +
    'INFO_COLOR SUCCESS_COLOR BACKGROUND_LIGHT_URL BACKGROUND_DARK_URL DID_PLC_URL RECOVERY_DID_KEY ' +
    'SERVICE_HANDLE_DOMAINS HANDLE_BACKUP_NAMESERVERS ENTRYWAY_URL ENTRYWAY_API_URL ENTRYWAY_DID ' +
    'ENTRYWAY_JWT_VERIFY_KEY_K256_PUBLIC_KEY_HEX ENTRYWAY_PLC_ROTATION_KEY EMAIL_FROM_ADDRESS ' +
    'MODERATION_EMAIL_ADDRESS BSKY_APP_VIEW_URL BSKY_APP_VIEW_DID BSKY_APP_VIEW_CDN_URL_PATTERN ' +
    'BSKY_CHAT_URL BSKY_CHAT_DID MOD_SERVICE_URL MOD_SERVICE_DID REPORT_SERVICE_URL REPORT_SERVICE_DID CRAWLERS ' +
    'PLC_ROTATION_KEY_KMS_KEY_ID LEXICON_AUTHORITY_DID SPACES_MIGRATION',
)
const flags = names(
  'ACCEPTING_REPO_IMPORTS ENABLE_DID_DOC_WITH_SESSION ENTRYWAY_REQUIRE_SERVICE_AUTH ' +
    'EMAIL_DISABLE_CONFIRMATION_LINK PROXY_PREFER_COMPRESSED INVITE_REQUIRED RATE_LIMITS_ENABLED',
)
const numbers = names(
  'MAX_REPO_IMPORT_SIZE BLOB_UPLOAD_LIMIT DID_CACHE_STALE_TTL DID_CACHE_MAX_TTL ID_RESOLVER_TIMEOUT ' +
    'INVITE_INTERVAL INVITE_EPOCH MAX_SUBSCRIPTION_BUFFER REPO_BACKFILL_LIMIT_MS ' +
    'BSKY_APP_VIEW_MAX_REQUESTS_PER_SECOND BSKY_APP_VIEW_MAX_CONCURRENT_REQUESTS ' +
    'BSKY_APP_VIEW_MAX_QUEUED_REQUESTS BSKY_APP_VIEW_MAX_QUEUE_MS FETCH_MAX_RESPONSE_SIZE ' +
    'PROXY_HEADERS_TIMEOUT PROXY_BODY_TIMEOUT PROXY_MAX_RESPONSE_SIZE PROXY_MAX_RETRIES ' +
    'SPACES_MIGRATION_PUBLISH_INTERVAL_MS SPACES_MIGRATION_JITTER_WINDOW_MS SPACES_MIGRATION_SWEEP_INTERVAL_MS',
)
const privateNames = names(
  'JWT_SECRET ADMIN_PASSWORD DPOP_SECRET PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX ENTRYWAY_ADMIN_TOKEN ' +
    'HCAPTCHA_SECRET_KEY HCAPTCHA_TOKEN_SALT RATE_LIMIT_BYPASS_KEY RATE_LIMIT_BYPASS_IPS',
)
const smtp = names('EMAIL_SMTP_URL MODERATION_EMAIL_SMTP_URL')
const unsafe = names('DEV_MODE DISABLE_SSRF_PROTECTION DISABLE_IP_RATE_LIMITS')
const replaced = names(
  'PORT TRUSTED_PROXIES DATA_DIRECTORY SQLITE_DISABLE_WAL_AUTO_CHECKPOINT SQLITE_SYNCHRONOUS_FULL ' +
    'ACCOUNT_DB_LOCATION SEQUENCER_DB_LOCATION DID_CACHE_DB_LOCATION ACTOR_STORE_DIRECTORY ACTOR_STORE_CACHE_SIZE ' +
    'BLOBSTORE_S3_BUCKET BLOBSTORE_S3_REGION BLOBSTORE_S3_ENDPOINT BLOBSTORE_S3_FORCE_PATH_STYLE ' +
    'BLOBSTORE_S3_ACCESS_KEY_ID BLOBSTORE_S3_SECRET_ACCESS_KEY BLOBSTORE_S3_UPLOAD_TIMEOUT_MS ' +
    'BLOBSTORE_S3_REQUEST_TIMEOUT_MS BLOBSTORE_S3_PRESIGNED_DOWNLOADS BLOBSTORE_DISK_LOCATION ' +
    'BLOBSTORE_DISK_TMP_LOCATION REDIS_SCRATCH_ADDRESS REDIS_SCRATCH_PASSWORD USE_SYSTEM_DNS_LOOKUP PROXY_ALLOW_HTTP2',
)
export const nativeSettings = Object.freeze([
  'PDS_HOSTNAME',
  ...publicNames,
  ...flags,
  ...numbers,
  ...privateNames,
  ...smtp,
  ...unsafe,
  ...replaced,
])
const extensions = names('UNSAFE_DISABLE_INVITE_CODES KEY_ENCRYPTION_SECRET MAINTENANCE_SECRET')
const aws = [
  'AWS_REGION',
  'AWS_DEFAULT_REGION',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
]
const randomSecret = () => randomBytes(32).toString('hex')
const hex = /^[a-f0-9]{64}$/i

class ConfigError extends Error {}
function check(ok, message) {
  if (!ok) throw new ConfigError(message)
}

function options(args) {
  const string = { type: 'string' }
  const bool = { type: 'boolean' }
  let parsed
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        hostname: string,
        env: string,
        email: string,
        'moderation-email': string,
        worker: string,
        bucket: string,
        'zone-limit': string,
        out: string,
        route: { type: 'string', multiple: true },
        'keep-smtp': bool,
        help: bool,
      },
    })
  } catch {
    throw new ConfigError(usage)
  }
  const {
    positionals: [mode, ...more],
    values,
  } = parsed
  if (values.help) return { help: true }
  check(
    more.length === 0 &&
      ((mode === 'fresh' && values.hostname && values.env === undefined && !values['keep-smtp']) ||
        (mode === 'import' && values.env && values.hostname === undefined)),
    usage,
  )
  return { mode, ...values }
}

function fresh(hostname) {
  return {
    PDS_HOSTNAME: hostname,
    PDS_ADMIN_PASSWORD: randomSecret(),
    PDS_JWT_SECRET: randomSecret(),
    PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX: Buffer.from(
      secp256k1.utils.randomSecretKey(),
    ).toString('hex'),
    PDS_DPOP_SECRET: randomSecret(),
    PDS_DID_PLC_URL: 'https://plc.directory',
    PDS_BSKY_APP_VIEW_URL: 'https://api.bsky.app',
    PDS_BSKY_APP_VIEW_DID: 'did:web:api.bsky.app',
    PDS_REPORT_SERVICE_URL: 'https://mod.bsky.app',
    PDS_REPORT_SERVICE_DID: 'did:plc:ar7c4by46qjdydhdevvrndac',
    PDS_CRAWLERS: 'https://bsky.network',
    PDS_BLOB_UPLOAD_LIMIT: '314572800',
  }
}

// Require unambiguous, one-line dotenv assignments. parseEnv alone silently
// accepts some malformed lines, comments inside bare secrets and duplicates.
function readNative(text, warn) {
  check(!text.includes('\0'), 'Invalid binary input')
  const env = Object.create(null)
  const seen = new Set()
  let ignored = 0
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    if (/^\s*(?:#|$)/.test(line)) continue
    const bad = 'Malformed assignment on line ' + (i + 1) + '. Quote values containing #.'
    const match = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*)$/.exec(line)
    check(match, bad)
    const [, key, value] = match
    check(!seen.has(key), 'Duplicate assignment on line ' + (i + 1))
    seen.add(key)
    if (['"', "'", '\x60'].includes(value[0])) {
      const end = value.indexOf(value[0], 1)
      check(end !== -1 && /^\s*(?:#.*)?$/.test(value.slice(end + 1)), bad)
    } else {
      check(!/^[^#]*\S#|^#/.test(value), bad)
    }
    const parsed = parseEnv(line)
    check(Object.hasOwn(parsed, key) && !/[\r\n]/.test(parsed[key]), bad)
    if (!nativeSettings.includes(key) && !extensions.includes(key) && !aws.includes(key)) {
      check(!/^PDS_/i.test(key), 'Unknown PDS setting on line ' + (i + 1))
      ignored++
    } else if (parsed[key] !== '') {
      env[key] = parsed[key]
    } else if (extensions.includes(key) || key === 'PDS_DPOP_SECRET') {
      throw new ConfigError('Remove or supply a value for ' + key)
    }
  }
  if (ignored) warn('Ignored ' + ignored + ' unrelated host or logging setting(s).')
  return env
}

function dns(name) {
  return (
    typeof name === 'string' &&
    name.length <= 253 &&
    /\.[a-z][a-z0-9-]+$/.test(name) &&
    name.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  )
}

export function routes(env, override) {
  const suffixes = env.PDS_SERVICE_HANDLE_DOMAINS?.split(',') ?? ['.' + env.PDS_HOSTNAME]
  check(
    suffixes.every((s) => s.startsWith('.') && dns(s.slice(1))),
    'Invalid PDS_SERVICE_HANDLE_DOMAINS',
  )
  const patterns = override ?? [env.PDS_HOSTNAME + '/*', ...suffixes.map((s) => '*' + s + '/*')]
  check(
    patterns.every((p) => p.endsWith('/*') && dns(p.slice(0, -2).replace(/^\*\./, ''))),
    'Expected --route HOST/* or --route *.HOST/*',
  )
  return [...new Set(patterns)]
}

function integer(value, key, minimum = 0) {
  check(
    /^\d+$/.test(value) && Number.isSafeInteger(+value) && +value >= minimum,
    'Invalid integer for ' + key,
  )
  return Number(value)
}

function validate(env) {
  check(dns(env.PDS_HOSTNAME), 'Supply a lowercase public DNS name for PDS_HOSTNAME')
  for (const key of [...unsafe, 'PDS_UNSAFE_DISABLE_INVITE_CODES']) {
    check(!env[key] || ['false', '0'].includes(env[key]), 'Public configuration refuses ' + key)
  }
  for (const key of ['PDS_INVITE_REQUIRED', 'PDS_RATE_LIMITS_ENABLED']) {
    check(!env[key] || ['true', '1'].includes(env[key]), 'Public configuration requires ' + key)
  }
  for (const key of flags) {
    check(!env[key] || ['true', 'false', '1', '0'].includes(env[key]), 'Invalid boolean for ' + key)
  }
  for (const key of numbers) if (env[key]) integer(env[key], key)
  for (const key of publicNames) {
    if (!env[key]) continue
    if (key.endsWith('_DID')) check(isValidDid(env[key]), 'Invalid DID for ' + key)
    if (
      key.endsWith('_URL') ||
      key === 'PDS_CRAWLERS' ||
      key === 'PDS_OAUTH_TRUSTED_CLIENTS' ||
      key === 'PDS_BSKY_APP_VIEW_CDN_URL_PATTERN'
    ) {
      const list = key === 'PDS_CRAWLERS' || key === 'PDS_OAUTH_TRUSTED_CLIENTS'
      for (const value of list ? env[key].split(',') : [env[key]]) {
        const url = URL.parse(value)
        check(
          url?.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash,
          'Use a public HTTPS URL without credentials, query or fragment for ' + key,
        )
      }
    }
  }
  for (const group of [
    'HCAPTCHA_SITE_KEY HCAPTCHA_SECRET_KEY HCAPTCHA_TOKEN_SALT',
    'BSKY_APP_VIEW_URL BSKY_APP_VIEW_DID',
    'BSKY_CHAT_URL BSKY_CHAT_DID',
    'MOD_SERVICE_URL MOD_SERVICE_DID',
    'REPORT_SERVICE_URL REPORT_SERVICE_DID',
    'ENTRYWAY_URL ENTRYWAY_DID ENTRYWAY_JWT_VERIFY_KEY_K256_PUBLIC_KEY_HEX ENTRYWAY_PLC_ROTATION_KEY',
  ]) {
    const keys = names(group)
    if (keys.some((key) => env[key]))
      check(
        keys.every((key) => env[key]),
        'Incomplete settings for ' + keys[0],
      )
  }
  check(
    !env.PDS_SPACES_MIGRATION ||
      ['disabled', 'enabled', 'complete'].includes(env.PDS_SPACES_MIGRATION),
    'Invalid PDS_SPACES_MIGRATION',
  )
}

function credentials(env, keepSmtp) {
  const secrets = pick(env, privateNames)
  check(
    secrets.PDS_ADMIN_PASSWORD && secrets.PDS_JWT_SECRET,
    'Set PDS_ADMIN_PASSWORD and PDS_JWT_SECRET',
  )
  const key = secrets.PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX
  check(
    Boolean(key) !== Boolean(env.PDS_PLC_ROTATION_KEY_KMS_KEY_ID),
    'Supply exactly one PLC rotation key provider',
  )
  if (key) {
    check(hex.test(key) && secp256k1.utils.isValidSecretKey(key), 'Invalid PLC rotation key')
  } else {
    check(
      env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY,
      'Supply AWS credentials for the existing KMS key',
    )
    Object.assign(
      secrets,
      pick(
        env,
        aws.filter((k) => k !== 'AWS_DEFAULT_REGION'),
      ),
    )
    secrets.AWS_REGION ??= env.AWS_DEFAULT_REGION
    check(/^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/.test(secrets.AWS_REGION), 'Supply AWS_REGION for KMS')
  }
  secrets.PDS_KEY_ENCRYPTION_SECRET = env.PDS_KEY_ENCRYPTION_SECRET ?? randomSecret()
  secrets.PDS_MAINTENANCE_SECRET = env.PDS_MAINTENANCE_SECRET ?? randomSecret()
  check(hex.test(secrets.PDS_KEY_ENCRYPTION_SECRET), 'Invalid PDS_KEY_ENCRYPTION_SECRET')
  check(/^[a-f0-9]{64}$/.test(secrets.PDS_MAINTENANCE_SECRET), 'Invalid PDS_MAINTENANCE_SECRET')
  check(!secrets.PDS_DPOP_SECRET || hex.test(secrets.PDS_DPOP_SECRET), 'Invalid PDS_DPOP_SECRET')
  const operational = [secrets.PDS_MAINTENANCE_SECRET, secrets.PDS_KEY_ENCRYPTION_SECRET]
  for (const value of operational) {
    check(
      Object.values(secrets).filter((item) => item === value).length === 1,
      'Use independent maintenance and encryption secrets',
    )
  }
  if (keepSmtp) {
    check(
      smtp.some((k) => env[k]),
      'No SMTP settings to retain',
    )
    for (const name of smtp) {
      if (!env[name]) continue
      const url = URL.parse(env[name])
      check(
        url &&
          dns(url.hostname) &&
          !url.hash &&
          ((url.protocol === 'smtps:' && (!url.port || url.port === '465') && !url.search) ||
            (url.protocol === 'smtp:' && url.port === '587' && url.search === '?requireTLS=true')),
        'Use SMTPS on 465 or SMTP on 587 with ?requireTLS=true for ' + name,
      )
      secrets[name] = env[name]
    }
  }
  return secrets
}

function pick(env, keys) {
  return Object.fromEntries(keys.filter((k) => env[k] !== undefined).map((k) => [k, env[k]]))
}

function deployment(env, opts, secrets, warn) {
  const hostname = env.PDS_HOSTNAME
  const worker = opts.worker ?? 'pdsflare'
  const bucket = opts.bucket ?? worker + '-blobs'
  check(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(worker), 'Invalid --worker name')
  check(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket), 'Invalid --bucket name')
  const vars = pick(env, [...publicNames, ...numbers, ...flags])
  vars.PDS_INVITE_REQUIRED = 'true'
  vars.PDS_RATE_LIMITS_ENABLED = 'true'
  vars.PDS_EMAIL_FROM_ADDRESS = opts.email ?? vars.PDS_EMAIL_FROM_ADDRESS ?? 'accounts@' + hostname
  vars.PDS_MODERATION_EMAIL_ADDRESS =
    opts['moderation-email'] ?? vars.PDS_MODERATION_EMAIL_ADDRESS ?? 'moderation@' + hostname
  try {
    senderAddresses(vars)
  } catch {
    throw new ConfigError('Expected one valid sender per mail setting')
  }
  if (smtp.some((k) => env[k]) && !opts['keep-smtp'])
    warn('SMTP URLs omitted. Using the EMAIL binding.')
  if (smtp.some((k) => !secrets[k]))
    warn('Verify the configured sender domains in Cloudflare Email Service.')
  const limit = integer(opts['zone-limit'] ?? '100000000', '--zone-limit', 1)
  // In the pinned PDS, an unset blob limit defaults to 5 MiB, and an
  // unset repo import limit inherits the effective blob limit.
  vars.PDS_BLOB_UPLOAD_LIMIT ??= '5242880'
  for (const key of ['PDS_BLOB_UPLOAD_LIMIT', 'PDS_MAX_REPO_IMPORT_SIZE']) {
    if (vars[key] && integer(vars[key], key, 1) > limit) {
      vars[key] = String(limit)
      warn(key + ' reduced to ' + limit + ' bytes. Check the zone request limit.')
    }
  }
  const skipped = replaced.filter((k) => env[k])
  if (skipped.length)
    warn(
      'Replaced by Workers services or ignored. See docs/configuration.md for ' +
        skipped.join(', '),
    )
  if (env.PDS_BLOBSTORE_S3_BUCKET)
    warn('Stage S3 blobs in the offline snapshot. Reconfigure presigning separately for R2.')
  if (opts.mode === 'import') {
    vars.PDS_MAINTENANCE_MODE = 'import'
    vars.PDS_REQUIRE_RESTORE = 'true'
    if (!opts.route)
      warn(
        'Default routes include the native hostname. Review before deploy or use --route for staging.',
      )
  }
  const implicit = names(
    'ADMIN_PASSWORD JWT_SECRET PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX KEY_ENCRYPTION_SECRET',
  )
  if (vars.PDS_MAINTENANCE_MODE) implicit.push('PDS_MAINTENANCE_SECRET')
  return {
    worker,
    hostname,
    bucket,
    routes: routes(env, opts.route),
    vars,
    secrets: Object.keys(secrets)
      .filter((k) => !implicit.includes(k))
      .sort(),
  }
}

export async function writePair(dir, settings, secrets) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const files = []
  try {
    for (const [name, data] of [
      ['.secrets.json', secrets],
      ['.deployment.json', settings],
    ]) {
      const path = join(dir, name)
      const file = await open(path, 'wx', 0o600)
      files.push(path)
      try {
        await file.writeFile(JSON.stringify(data, null, 2) + '\n')
      } finally {
        await file.close()
      }
    }
  } catch (error) {
    for (const path of files) await unlink(path)
    if (error.code === 'EEXIST')
      throw new ConfigError('Output already exists. Choose another --out directory.')
    throw error
  }
}

export async function configure(args, warn = console.error) {
  const opts = options(args)
  if (opts.help) return usage
  const env =
    opts.mode === 'fresh'
      ? fresh(opts.hostname)
      : readNative(await readFile(opts.env, 'utf8'), warn)
  validate(env)
  const secrets = credentials(env, opts['keep-smtp'])
  const settings = deployment(env, opts, secrets, warn)
  await writePair(opts.out ?? '.', settings, secrets)
  return 'Created .deployment.json and .secrets.json. Securely back up the secrets before deployment.'
}

if (import.meta.main) {
  try {
    console.log(await configure(process.argv.slice(2)))
  } catch (error) {
    console.error(
      error instanceof ConfigError ? error.message : 'Unable to read or write configuration files.',
    )
    process.exitCode = 1
  }
}

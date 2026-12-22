import { spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { readFileSync, writeFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs'

function run(command, ...args) {
  const result = spawnSync(command, args, { stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0)
    throw new Error(command + ' ' + args[0] + ' failed (' + (result.signal ?? result.status) + ')')
}

function report(folder) {
  const routes = JSON.parse(readFileSync('docs/routes.json'))
  const provider = readFileSync(
    'node_modules/@atproto/oauth-provider/dist/router/create-api-middleware.js',
    'utf8',
  )
  const browser = Array.from(
    provider.matchAll(/endpoint: '(\/[^']+)'/g),
    ([, path]) => '/@atproto/oauth-provider/~api' + path,
  )
  if (browser.length !== 25 || new Set(browser).size !== 25)
    throw new Error('OAuth endpoint registration changed. Review the pinned provider.')
  const status = {}
  for (const path of browser) status[path] = new Set()
  for (const route of Object.keys(routes)) status['/xrpc/' + route] = new Set()
  for (const file of readdirSync(folder)) {
    for (const line of readFileSync(join(folder, file), 'utf8').trim().split('\n')) {
      if (!line) continue
      const [route, code] = JSON.parse(line)
      status[route]?.add(code)
    }
  }
  const results = Object.fromEntries(
    Object.keys(status)
      .sort()
      .map((route) => [route, Array.from(status[route]).sort()]),
  )
  writeFileSync('dist/route-status.json', JSON.stringify(results, null, 2) + '\n')
  const missing = Object.keys(routes).filter(
    (name) => !results['/xrpc/' + name].some((c) => c === 101 || (c >= 200 && c < 300)),
  )
  console.log(
    Object.keys(routes).length - missing.length,
    'of',
    Object.keys(routes).length,
    'registered XRPC methods returned 2xx or 101 in the Worker tests',
  )
  if (missing.length) console.log('No successful response observed:', missing.join(', '))
  const untested = browser.filter((path) => !results[path].includes(200))
  console.log(
    browser.length - untested.length,
    'of',
    browser.length,
    'browser API routes returned 200',
  )
  if (untested.length) console.log('No successful browser response observed:', untested.join(', '))
  return missing.length === 0 && untested.length === 0
}
run('npm', 'run', 'build')
run('npm', 'run', 'typecheck')
run('npm', 'run', 'audit')
process.env.LOG_ENABLED = 'false'
run('npm', 'run', 'test:native')
const folder = mkdtempSync(resolve('dist', 'status-'))
process.env.PDSFLARE_COVERAGE_DIR = folder
let covered = false
try {
  const suites = readdirSync('test')
    .filter((f) => f.endsWith('.test.mjs'))
    .sort()
  run(process.execPath, '--test', '--test-concurrency=1', ...suites.map((f) => join('test', f)))
  run('npm', 'run', 'test:upstream')
} finally {
  covered = report(folder)
  rmSync(folder, { recursive: true, force: true })
}
if (!covered) throw new Error('Incomplete XRPC or browser API route coverage')
run('cf', 'workers', 'check', '--prebuilt', '--outfile', 'dist/worker-startup.cpuprofile')
run('cf', 'deploy', '--dry-run', '--prebuilt')

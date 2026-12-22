import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const adapter = (module) =>
  fileURLToPath(new URL(`../src/federation/${module}.ts`, import.meta.url))
const keypair = join(dirname(createRequire(import.meta.url).resolve('@atproto/aws')), 'kms.js')

export function federationPlugin() {
  return {
    name: 'pds-federation',
    setup(build) {
      build.onResolve({ filter: /^pdsflare:kms-keypair$/ }, () => ({ path: keypair }))
      build.onResolve({ filter: /^@aws-sdk\/client-kms$/ }, ({ importer }) => {
        if (importer === keypair) return { path: adapter('kms') }
      })
      build.onResolve({ filter: /^nodemailer$/ }, ({ importer }) => {
        if (/[/\\]@atproto[/\\]pds[/\\]dist[/\\]context\.js$/.test(importer)) {
          return { path: adapter('mail') }
        }
      })
      build.onLoad(
        {
          filter: /[/\\]@atproto[/\\]pds[/\\]dist[/\\]config[/\\]config\.js$/,
        },
        async ({ path }) => {
          const source = await readFile(path, 'utf8')
          const config = 'export const envToCfg = (env) => {'
          if (!source.includes(config)) throw new Error('Review native email configuration')
          // An explicit SMTP URL opts into the original transport. With only
          // the sender set, use the binding for that class of transactional mail.
          const contents = source.replace(
            config,
            `${config}
          env = { ...env };
          if (env.emailFromAddress) env.emailSmtpUrl ||= 'cloudflare:email';
          if (env.moderationEmailAddress) env.moderationEmailSmtpUrl ||= 'cloudflare:email';
        `,
          )
          return { contents, loader: 'js' }
        },
      )

      // Leave SMTP, STARTTLS, authentication and MIME to Nodemailer. Worker
      // sockets resolve the original hostname and preserve it for TLS. Never
      // share a pooled socket with a later request in the same isolate.
      build.onLoad(
        {
          filter: /[/\\]nodemailer[/\\]lib[/\\]shared[/\\]index\.js$/,
        },
        async ({ path }) => {
          const source = await readFile(path, 'utf8')
          const resolver =
            /const dns = require\('dns'\);[\s\S]*?module\.exports\.resolveHostname = [\s\S]*?(?=module\.exports\.parseConnectionUrl =)/
          const parser = /(module\.exports\.parseConnectionUrl = [\s\S]*?)return options;\s*\};/
          if (!resolver.test(source) || !parser.test(source)) throw new Error('Review SMTP adapter')
          const contents = source
            .replace(
              resolver,
              `
          const net = require('net');
          module.exports.resolveHostname = (options, callback) => {
            const host = options.host || options.servername;
            callback(null, { host, servername: options.servername || (net.isIP(host) ? false : host) });
          };
        `,
            )
            .replace(parser, '$1options.pool = false; return options; };')
          return { contents, loader: 'js' }
        },
      )
      build.onResolve({ filter: /^\.\/dispatch\.js$/ }, ({ importer }) => {
        if (/[/\\]@atproto-labs[/\\]fetch-node[/\\]dist[/\\]/.test(importer)) {
          return { path: adapter('dispatcher') }
        }
      })

      build.onLoad(
        {
          filter: /[/\\]@atproto[/\\]identity[/\\]dist[/\\]handle[/\\]index\.js$/,
        },
        async ({ path }) => {
          const source = await readFile(path, 'utf8')
          const backup =
            /const resolver = new dns\.Resolver\(\);\s*resolver\.setServers\(backupIps\);\s*chunkedResults = await resolver\.resolveTxt\(([^;]+)\);/
          if (!backup.test(source)) throw new Error(`Review backup DNS adapter for ${path}`)
          return {
            contents:
              `import { backupTxt } from ${JSON.stringify(adapter('dns'))};\n` +
              source.replace(
                backup,
                'chunkedResults = await backupTxt($1, backupIps, this.timeout);',
              ),
            loader: 'js',
          }
        },
      )

      build.onLoad(
        {
          filter: /[/\\]@atproto[/\\]pds[/\\]dist[/\\](pipethrough|proxy-limiter|crawlers)\.js$/,
        },
        async ({ path }) => {
          let contents = await readFile(path, 'utf8')
          const replace = (pattern, replacement) => {
            if (!pattern.test(contents)) throw new Error(`Review federation adapter for ${path}`)
            contents = contents.replace(pattern, () => replacement)
          }
          if (path.endsWith('pipethrough.js')) {
            replace(/import \{ Agent, Pool, interceptors \} from 'undici';/, '')
            replace(
              /import \{ createLimitedLookup, createUnicastLookup, isUnicastIp, \} from '@atproto-labs\/fetch-node';/,
              "export { systemDnsLookup as safeSystemDnsLookup } from '@atproto-labs/fetch-node';",
            )
            replace(
              /import \{ ProxyLimitExceededError, limiterInterceptor, \} from '\.\/proxy-limiter\.js';[\s\S]*?export function buildProxyAgent\(cfg, limiter\) \{[\s\S]*?(?=export const proxyHandler =)/,
              `import { ProxyLimitExceededError } from './proxy-limiter.js';
             export { buildProxyAgent } from ${JSON.stringify(adapter('proxy'))};
            `,
            )
          } else if (path.endsWith('proxy-limiter.js')) {
            // Preserve the original error class for throwIfLimitExceeded() and
            // the limiterFetch wrapper used by the configured AppView client.
            replace(
              /export class ProxyLimiter \{[\s\S]*?(?=export function limiterFetch\()/,
              `import { acquireRemote } from ${JSON.stringify(adapter('client'))};
             export class ProxyLimiter {
               constructor(options, observer) {
                 this.acquire = () => acquireRemote(options, observer, ProxyLimitExceededError)
               }
             }
            `,
            )
          } else {
            replace(
              /    notifyOfUpdate\(\) \{[\s\S]*?(?=    requestCrawl\(\) \{)/,
              `    notifyOfUpdate() {
              if (!this.crawlers.length || Date.now() - this.lastNotified <= NOTIFY_THRESHOLD) return;
              this.backgroundQueue.add(async () => {
                if (await claimCrawl(this.hostname, NOTIFY_THRESHOLD)) {
                  this.lastNotified = Date.now();
                  this.requestCrawl();
                }
              });
            }
            `,
            )
            contents = `import { claimCrawl } from ${JSON.stringify(adapter('client'))};\n${contents}`
          }
          return { contents, loader: 'js' }
        },
      )
    },
  }
}

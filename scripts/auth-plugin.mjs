import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const manifestFile = createRequire(import.meta.url).resolve(
  '@atproto/oauth-provider-ui/bundle-manifest.json',
)
const assetReader = fileURLToPath(new URL('../src/auth/assets.ts', import.meta.url))
const keys = fileURLToPath(new URL('../src/auth/keys.ts', import.meta.url))

function adapt(path, contents, pattern, replacement) {
  if (!pattern.test(contents)) throw new Error(`Review authentication adapter for ${path}`)
  return contents.replace(pattern, () => replacement)
}

function installSigningKeys(build) {
  const filter =
    /[/\\](?:@atproto[/\\]pds[/\\]dist[/\\]auth-verifier|jose[/\\]dist[/\\]node[/\\]esm[/\\]runtime[/\\](?:jwk_to_key|key_to_jwk|node_key|verify))\.js$/
  build.onLoad({ filter }, async ({ path }) => {
    let contents = await readFile(path, 'utf8')
    const patch = (pattern, replacement) => {
      contents = adapt(path, contents, pattern, replacement)
    }
    if (path.endsWith('node_key.js')) {
      // workerd accepts a nested JWK with dsaEncoding or RSA-PSS options.
      // A nested PublicKeyObject instead raises ERR_INVALID_ARG_TYPE.
      patch(
        /return options \? \{ \.\.\.options, key \} : key;/,
        `if (options && key.type === 'public') {
          return { ...options, format: 'jwk', key: key.export({ format: 'jwk' }) };
        }
        return options ? { ...options, key } : key;`,
      )
    } else if (path.endsWith('verify.js')) {
      // Keep jose's algorithm, key and curve checks ahead of verification.
      patch(
        /const keyInput = nodeKey\(alg, k\);/,
        `const keyInput = nodeKey(alg, k);
        if (alg === 'ES256K') return verifyES256K(k, signature, data);
        if (alg.startsWith('PS')) return verifyPSS(alg, keyInput.key, signature, data);`,
      )
      contents = `import { verifyES256K, verifyPSS } from ${JSON.stringify(keys)};\n` + contents
    } else if (path.endsWith('key_to_jwk.js')) {
      patch(
        /let keyObject;/,
        `if (key?.kty === 'EC' && key.crv === 'secp256k1' && key.type === 'public') return { ...key };
        let keyObject;`,
      )
    } else {
      patch(/return createPublicKey\(/, 'return importPublicKey(')
      contents = `import { importPublicKey } from ${JSON.stringify(keys)};\n` + contents
    }
    return { contents }
  })
}

async function copyAssets(directory) {
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'))
  await mkdir(directory, { recursive: true })
  // Only ship manifest entries. Their ETags are opaque values supplied by
  // the upstream bundle, not hashes to be recalculated after packaging.
  for (const [filename, item] of Object.entries(manifest)) {
    if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(filename)) {
      throw new Error(`Unexpected OAuth asset filename: ${filename}`)
    }
    const bytes = item.data
      ? Buffer.from(item.data, 'base64')
      : await readFile(join(dirname(manifestFile), filename))
    await writeFile(join(directory, filename), bytes)
  }
}

export function authPlugin({ directory = resolve('dist/assets') } = {}) {
  return {
    name: 'pds-auth',
    setup(build) {
      installSigningKeys(build)
      build.onStart(() => copyAssets(directory))
      // Keep the provider's URL matching, request checks, ETags, HEAD, cache
      // headers and rendering. Only replace Node module resolution and file I/O.
      build.onLoad(
        {
          filter:
            /[/\\]@atproto[/\\]oauth-provider[/\\]dist[/\\]router[/\\]assets[/\\]assets(?:-manifest)?\.js$/,
        },
        async ({ path }) => {
          let contents = await readFile(path, 'utf8')
          const replace = (pattern, replacement) => {
            contents = adapt(path, contents, pattern, replacement)
          }
          if (path.endsWith('assets-manifest.js')) {
            replace(
              /^import \{ createReadStream \} from 'node:fs';[\s\S]*?import \{ Readable \} from 'node:stream';/,
              `import { openAsset } from ${JSON.stringify(assetReader)};`,
            )
            replace(
              /export function parseAssetsManifest\(manifestPath\) \{[\s\S]*?(?=    const assetsMiddleware =)/,
              `export function parseAssetsManifest(manifest) {
              const assets = new Map(Object.entries(manifest).map(([filename, item]) =>
                [filename, { ...item, stream: () => openAsset(filename) }]
              ));
            `,
            )
          } else {
            replace(
              /import \{ createRequire \} from 'node:module';/,
              `import manifest from ${JSON.stringify(manifestFile)};`,
            )
            replace(/const require = createRequire\(import.meta.url\);/, '')
            replace(
              /require\.resolve\('@atproto\/oauth-provider-ui\/bundle-manifest\.json'\)/,
              'manifest',
            )
          }
          return { contents, loader: 'js', watchFiles: [manifestFile] }
        },
      )
    },
  }
}

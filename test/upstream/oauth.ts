import { createHash, createSecretKey, randomBytes, randomUUID } from 'node:crypto'
import { calculateJwkThumbprint, exportJWK, generateKeyPair, SignJWT } from 'jose'
import {
  AccessTokenMode,
  JoseKey,
  OAuthProvider,
  LexResolver,
  LexResolverError,
} from '@atproto/oauth-provider/provider'
import { parseCid } from '@atproto/lex-data'
import { CODE_BYTES_LENGTH, CODE_PREFIX } from '@atproto/oauth-provider/constants'
import { OAuthStore } from 'pds-upstream/account-manager/oauth-store.js'
import { LEXICONS } from '../../.reference/atproto/packages/dev-env/src/service-profile-lexicon.ts'

// SpaceClient.asOAuth is synchronous. Keep the grant on the Node side until
// the first request, then use the pinned provider to issue a stateful token
// in that specific PDS's local directory. Only browser login and consent are
// fixture inputs. The Worker checks every access token, scope and DPoP proof.
export async function oauthFixture(cfg, accountManager, actorStore, env, run) {
  const issuer = cfg.service.publicUrl
  const noNetwork = async () => {
    throw new Error('Unexpected network lookup in the OAuth fixture')
  }
  // The lexicon test selects its local DID authority after publishing a
  // record. Resolve the record in that Worker's actual actor store.
  const local = new LexResolver({
    fetch: noNetwork,
    safeFetch: noNetwork,
    hooks: {
      onResolveAuthority: () => cfg.lexicon.didAuthority,
      async onFetch({ did, uri, nsid }) {
        const result = await actorStore.read(did, (store) => store.record.getRecord(uri, null))
        if (!result || result.takedownRef) throw new LexResolverError(nsid)
        return { cid: parseCid(result.cid), record: result.value }
      },
    },
  })
  const provider = new OAuthProvider({
    issuer,
    fetch: noNetwork,
    safeFetch: noNetwork,
    allowHttp: true,
    keyset: [
      await JoseKey.fromKeyLike(
        createSecretKey(Buffer.from(env.PDS_JWT_SECRET)),
        undefined,
        'HS256',
      ),
    ],
    dpopSecret: env.PDS_DPOP_SECRET,
    accessTokenMode: AccessTokenMode.stateful,
    store: new OAuthStore(accountManager, actorStore),
    lexResolver: {
      async get(nsid: string) {
        if (cfg.lexicon.didAuthority) return local.get(nsid)
        const lexicon = LEXICONS.find((doc) => doc.id === nsid)
        if (!lexicon) throw new Error('Unknown fixture lexicon ' + nsid)
        return { lexicon, uri: 'at://did:example:lexicons/com.atproto.lexicon.schema/' + nsid }
      },
    },
  })
  const grants = new Map<string, () => ReturnType<typeof issue>>()

  async function issue(did: string, scope: string) {
    const { publicKey, privateKey } = await generateKeyPair('ES256')
    const jwk = await exportJWK(publicKey)
    const dpop_jkt = await calculateJwkThumbprint(jwk)
    const client = {
      id: 'http://localhost',
      sessionLifetime: 300000,
      metadata: { grant_types: ['authorization_code'], dpop_bound_access_tokens: true },
    }
    const token = await provider.tokenManager.createToken(
      client,
      { method: 'none' },
      {},
      { did, pds: cfg.service.did },
      null,
      { client_id: client.id, scope, dpop_jkt },
      CODE_PREFIX + randomBytes(CODE_BYTES_LENGTH).toString('hex'),
    )
    const ath = createHash('sha256').update(token.access_token).digest('base64url')
    return async (request: Request) => {
      const { origin, pathname } = new URL(request.url)
      if (origin !== issuer) throw new Error('Unexpected fixture OAuth audience')
      const proof = await new SignJWT({
        ath,
        htu: origin + pathname,
        htm: request.method,
        nonce: provider.nextDpopNonce(),
      })
        .setProtectedHeader({ alg: 'ES256', typ: 'dpop+jwt', jwk })
        .setIssuedAt()
        .setJti(randomUUID())
        .sign(privateKey)
      request.headers.set('authorization', 'DPoP ' + token.access_token)
      request.headers.set('dpop', proof)
    }
  }

  return {
    provider,
    asOAuth(actor, scope: string) {
      const authorization = 'DPoP fixture-' + randomUUID()
      let issued: ReturnType<typeof issue> | undefined
      grants.set(authorization, () => (issued ??= run(() => issue(actor.did, scope))))
      return {
        client: actor.client,
        headers: { authorization },
        [Symbol.dispose]() {
          grants.delete(authorization)
        },
      }
    },
    async fetch(input: RequestInfo | URL, init?: RequestInit) {
      const request = new Request(input, init)
      const grant = grants.get(request.headers.get('authorization') ?? '')
      if (grant) await (await grant())(request)
      return fetch(request)
    },
  }
}

# Accounts and OAuth

The Worker runs the account manager, invite checks, session and app password logic, and OAuth provider from the pinned PDS package. The account directory Durable Object stores the upstream account and OAuth tables. The separate `AUTH` binding holds short-lived replay records and request counters.

## Finding an app or a browser

The [account API](https://github.com/bluesky-social/atproto/blob/348394af9110f42261299c8d15267286eaa716ee/packages/oauth/oauth-provider/src/router/create-api-middleware.ts#L585-L682) has two independent lists. Select the correct account on `/account`.

- **Devices** lists remembered browser sessions. A temporary browser login can leave this list empty.
- **Apps** lists OAuth grants still within the client's session and refresh lifetimes. An existing grant should appear after a refresh without signing out. An expired or revoked grant requires a new OAuth authorization.
- Main-password and app-password sign-ins through `com.atproto.server.createSession` use the [legacy refresh table](https://github.com/bluesky-social/atproto/blob/348394af9110f42261299c8d15267286eaa716ee/packages/pds/src/account-manager/helpers/auth.ts#L94-L110). A row records no client name, IP or user agent. Neither list includes these logins. Signing out of the browser leaves independent legacy sessions alive. `com.atproto.server.listAppPasswords` lists named credentials and cannot enumerate individual devices.

[Native and Worker tests](../test/auth-oauth.test.mjs) check each type and its revocation behavior.

## Configuration

Use the canonical HTTPS hostname for the public PDS. Keep invite codes required. Issue single-use codes through `com.atproto.server.createInviteCode` using the admin credential from a trusted operator environment. Never embed admin credentials in a browser application.

| Setting | Purpose |
| --- | --- |
| `PDS_HOSTNAME` | Canonical PDS hostname. In standalone mode this determines the OAuth issuer. |
| `PDS_JWT_SECRET` | Secret used for local session and OAuth JWTs. Preserve the original text exactly when migrating. |
| `PDS_ADMIN_PASSWORD` | Secret for admin XRPC requests using HTTP Basic with username `admin`. |
| `PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX` | Secret secp256k1 rotation key used for PLC updates. Preserve the existing key. When using the KMS adapter, configure `PDS_PLC_ROTATION_KEY_KMS_KEY_ID` instead. |
| `PDS_KEY_ENCRYPTION_SECRET` | Stable 32-byte secret encoded as 64 hex characters. Protects stored actor keys and derives keyed indexes for short-lived authentication state. Changing it without re-encrypting the actor keys can make them unreadable. |
| `PDS_DPOP_SECRET` | Optional secret of 64 hex characters for DPoP nonces. By default the Worker derives a stable secret from `PDS_KEY_ENCRYPTION_SECRET`. |
| `PDS_INVITE_REQUIRED` | Defaults to true. Startup rejects disabled invites outside localhost development mode. |
| `PDS_RATE_LIMITS_ENABLED` | Defaults to true. Keep enabled for public deployments. |
| `PDS_OAUTH_TRUSTED_CLIENTS` | Optional comma-separated OAuth client identifiers for the upstream trust policy. |
| `PDS_HCAPTCHA_SITE_KEY`, `PDS_HCAPTCHA_SECRET_KEY`, `PDS_HCAPTCHA_TOKEN_SALT` | The upstream provider enables hCaptcha when all three are present. Store the secret key and salt as Worker secrets. |

Keep secret values out of deployment JSON, the Worker bundle, source control and logs. Verify mail delivery before relying on email verification, password reset or email-based authentication. Local tests use ephemeral keys and simulated external services.

## Browser and API behavior

In standalone mode the provider serves `/account`, `/oauth/authorize`, `/oauth/par`, `/oauth/token`, `/oauth/revoke`, `/oauth/jwks` and the discovery documents. Keep the `ASSETS` binding and Worker-first routing enabled. The build copies the pinned OAuth UI manifest entries to `dist/assets`. The original middleware enforces browser fetch metadata, CSRF, cookie handling, content security policy, redirects and cache validators.

Clients should follow the issuer's DPoP nonce challenge and sign a new proof for each request. A replay check and a rate-limit increment each run inside one SQLite transaction on the shard selected by a keyed digest. The Worker uses 256 possible shards and evaluates expiry during each lookup. Alarms remove expired rows in batches. OAuth rate limiter failures follow the upstream fail-open policy. A failed replay check does not authorize a request.

Consent limits grants to the intersection of requested and approved scopes. A public client needs explicit trust to request silent authorization. The upstream provider skips persistent consent for loopback client IDs. A client with permission to manage account status can deactivate an account. This revokes OAuth sessions and app passwords. Reactivation requires the account management page or a full password session.

Cloudflare supplies the client IP via `CF-Connecting-IP`. The bridge discards incoming forwarding chains and reports port zero because the original client TCP port is unavailable. A verified Entryway relay token can supply the original user's IP.

## Entryway deployments

Configure `PDS_ENTRYWAY_URL`, `PDS_ENTRYWAY_DID`, `PDS_ENTRYWAY_JWT_VERIFY_KEY_K256_PUBLIC_KEY_HEX` and `PDS_ENTRYWAY_PLC_ROTATION_KEY` together. `PDS_ENTRYWAY_API_URL` overrides the API origin. `PDS_ENTRYWAY_ADMIN_TOKEN` is an optional secret that otherwise defaults to the admin password. `PDS_ENTRYWAY_REQUIRE_SERVICE_AUTH` enables mandatory service authentication on the upstream routes supporting that mode.

With Entryway configured, the protected resource metadata names the Entryway authorization server. The PDS redirects the change-password discovery URL there and omits its local OAuth provider routes. The build uses the existing Noble implementation for ES256K public-key verification, Web Crypto for RSA-PSS and the Workers Node compatibility APIs for the other advertised signature algorithms. The upstream JOSE code still checks the algorithm and claims.

## Moving an individual account

The public XRPC transfer flow preserves a DID while moving to an independently administered PDS. It requires valid credentials on the source, an invite on the destination and authority to change the DID document. It creates a new session, signing key and KEM key on the destination. Existing passwords, session grants, private Spaces and administrative state do not travel in a public CAR.

1. Obtain the destination DID through `describeServer`. Request a service token from the source with that audience and `com.atproto.server.createAccount` as the method.
2. Use the service token and destination invite to create a deactivated account with the existing DID. Choose destination credentials and sign in there.
3. Export and import the public CAR, copy the referenced blobs and transfer preferences separately. Check record and blob counts, including `listMissingBlobs`.
4. Inspect the destination's recommended credentials and the source DID's existing aliases and rotation keys. Preserve any recovery keys you intend to retain. Authorize and sign the PLC update at the source, then submit it at the destination. A completed Spaces migration requires a matching KEM key.
5. Activate the destination and verify its DID, repository, blobs and new writes before retiring the source. Treat PLC changes as public identity updates. For a whole-server move with existing keys and sessions, use the offline migration workflow.

## Local verification

Run `npm run build` and `node --test --test-concurrency=1 test/auth*.test.mjs test/accounts.test.mjs test/transfer.test.mjs`. The suite exercises the bundled Worker in Miniflare and compares selected workflows with the native PDS. It covers OAuth assets, cookie and CSRF handling, DPoP, signup, consent, scope reduction, revocation, account management, local email verification and 2FA, reset, invite contention, moderation, Node scrypt and JWT compatibility, app password privileges, restart persistence, Entryway key reservations and signed requests. The transfer test moves a repository and three blobs across two isolated Workers.

These tests exercise browser HTTP behavior directly. They do not execute the UI JavaScript in a real browser or contact a live Entryway, mail provider or PLC directory.

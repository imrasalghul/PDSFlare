# Configuring a Worker or moving a native PDS

Install the pinned dependencies with `npm ci` on Node 24.22.1 or newer. Run the converter once in a private working directory. It reads only the named input file and writes local JSON. It does not create Cloudflare resources, change DNS, deploy, move data or verify ownership of an email domain.

## Start a new service

```sh
npm run configure -- fresh --hostname pds.example.com \
  --email 'Example PDS <accounts@example.com>' \
  --moderation-email moderation@example.com
```

This generates distinct admin, JWT, DPoP, PLC rotation, actor encryption and maintenance credentials. It uses the upstream installer's PLC, AppView, report service and crawler defaults. Invites and rate limits are enabled. **Save a secure backup of the credentials before deployment.** Recreating the files with fresh keys for an existing installation breaks access to established identities, sessions or encrypted actor keys.

## Prepare an existing service

```sh
npm run configure -- import --env /private/native/pds.env \
  --route 'stage.example.com/*' --worker example-pds --bucket example-pds-blobs \
  --email accounts@example.com --moderation-email moderation@example.com
```

Use the original hostname and credentials. For an import, the example keeps that hostname in the PDS identity but routes **only the staging host** to the Worker. The destination starts in `PDS_MAINTENANCE_MODE=import`. Ordinary requests receive 503 and scheduled work stays off. Use a dedicated Worker and an empty private bucket. Keep native traffic away from the staging route.

The converter accepts one dotenv assignment per line, optional `export`, CRLF, comments and quoted strings. Quote values containing `#`, including colors and passwords. Supply literal resolved values. Node's `parseEnv` never evaluates shell commands or expands variable references. The converter rejects duplicate keys, malformed lines, unknown `PDS_` keys and ambiguous inline comments. Empty native placeholders generally mean unset. Remove a blank DPoP or Worker key assignment explicitly. If the native instance also takes settings from a service manager, reconcile them in a private copy of the file first. Unrelated host settings, including `LOG_ENABLED`, are ignored.

- `--out DIR` selects the output directory. The default is the current directory. New directories use mode `0700`. Both files use exclusive creation and mode `0600`, so rerunning never overwrites existing credentials.
- `--worker NAME` defaults to `pdsflare`. `--bucket NAME` defaults to the Worker name plus `-blobs`. Bind a private R2 bucket through `BLOBS`. The source S3 bucket, endpoint and credentials are never reused.
- `--route 'HOST/*'` or `--route '*.HOST/*'` replaces **all** default routes. Repeat for more than one route. Without an override both modes target the canonical hostname and the wildcard for each hosted handle suffix. Check DNS, TLS coverage and any other service sharing the zone before deploying. A route alone cannot establish DNS or certificate coverage.
- `--email` and `--moderation-email` override native senders. When omitted and absent on the source, the defaults are `accounts@HOST` and `moderation@HOST`. Enable [Cloudflare Email Service](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/) on each sender domain. The `EMAIL` binding limits senders to the configured envelope addresses and permits delivery to users. For a sender name in the inbox, set `--email 'Example PDS <accounts@example.com>'`. The full value appears in the From header. The binding allowlist uses the address alone. Set `--moderation-email` separately for messages sent through `com.atproto.admin.sendEmail`. The converter omits SMTP secrets unless an import explicitly uses `--keep-smtp`. This requires a public submission hostname with `smtps://` on port 465 or `smtp://` on 587 with `?requireTLS=true`. See [mail and federation](federation.md).
- `--zone-limit BYTES` defaults to `100000000`. It clamps larger single-request limits and leaves smaller ones intact. The native installer sets 314572800 bytes for a blob. A native PDS with no explicit blob setting defaults to 5242880 bytes. Unset repository import size inherits the blob limit. Check the [Cloudflare zone request body limit](https://developers.cloudflare.com/workers/platform/limits/) before raising the cap. Workers Paid alone does not raise it. Normal XRPC uploads use a single request. The offline migration tool chunks blob transfers.

### Review the files

`.deployment.json` contains the public hostname, Worker name, routes, bucket, public `vars` as strings and any additional secret **names**. `cloudflare.config.ts` declares the standard secret bindings. `.secrets.json` is a flat JSON object mapping every declared secret name to its string value. Keep both files outside source control, and never put private values in `vars`, shell arguments, a build artifact or a support log. For an alternate output directory, point `PDSFLARE_CONFIG` at its `.deployment.json` before building and pass the matching secrets path to `cf`.

```sh
npm run build
npx cf deploy --prebuilt --secrets-file .secrets.json --dry-run
```

The dry run checks local packaging. It cannot verify live permissions, DNS, R2 contents, TLS, mail, KMS or PLC access. Review the destination and routes before a real `npx cf deploy --prebuilt --secrets-file .secrets.json`. Rebuild after editing public settings or declarations.

### Optional Chat service

By default, `chat.bsky.*` requests go to the configured AppView. To route them to a separate Chat service, add both settings to the native input before importing, or set both names under `vars` in `.deployment.json` and rebuild. Use the service's bare DID and its public HTTPS endpoint.

```dotenv
PDS_BSKY_CHAT_DID=did:web:chat.example.org
PDS_BSKY_CHAT_URL=https://messages.example.org
```

Verify the DID and endpoint with the service operator before enabling them. The PDS trusts the configured URL and sends signed requests there without resolving the DID document or applying the proxy's checks for user-supplied URLs. An explicit `atproto-proxy` header takes precedence over default routing. Only the exact value `did:web:chat.example.org#bsky_chat` selects this example's trusted Chat endpoint. Another service ID on the same DID uses normal DID service resolution and proxy protections. The AppView request limits do not apply to the dedicated Chat endpoint.

### Complete a native migration

Follow the [migration and rollback guide](MIGRATION.md) before switching any traffic. The converter sets `PDS_REQUIRE_RESTORE=true` on an import. Retain it when serving. An empty directory or interrupted restore will then yield HTTP 503. This also protects an existing deployment from an accidental switch to a new namespace. The directory stores a verifier for the actor key encryption secret. Losing that secret prevents access to the keys.

Use `npm run migrate -- check /private/snapshot` to validate a stopped native copy. For remote transfers, set `PDS_ORIGIN` to the protected HTTPS origin and pass `--profile /private/pds-move/import` or the matching backup profile to the migration CLI. The profile loader reads the owner-only secrets file. An alternative is to supply `PDS_MAINTENANCE_SECRET` through a secret manager.

Derive each subsequent deployment in a separate directory. For example, `npm run phase -- serve --from /private/pds-move/import --out /private/pds-move/live --canonical` selects the canonical routes, retains identity, encryption and login keys and removes maintenance access. The `backup` and `ops` modes generate a new maintenance secret. The phase command only writes local files. Rebuild using the corresponding `PDSFLARE_CONFIG` and review the dry run before deploying. Never allow both servers to accept writes.

## Native environment reference

The table covers all 110 settings read by `@atproto/pds` 0.7.3. The converter preserves listed public settings as string bindings unless the table describes another action. Review URLs as public configuration. They must use HTTPS without user information, query strings or fragments. Comma-separated lists follow the native parser. Use lowercase DNS names, explicit `true`/`false` or `1`/`0` for booleans, and nonnegative decimal integers.

| Native settings | Worker behavior |
| --- | --- |
| `PDS_HOSTNAME` | Required canonical hostname, stored as top-level `hostname`. Imports cannot rename it. |
| `PDS_PORT`, `PDS_TRUSTED_PROXIES` | Omitted. Workers handles ingress and the bridge supplies Cloudflare's connecting IP. |
| `PDS_SERVICE_DID`, `PDS_SERVICE_NAME`, `PDS_VERSION` | Service identity, branding name and reported version. The version defaults to `0.4.7003`, using the distribution numbering convention for server package 0.7.3. |
| `PDS_HOME_URL`, `PDS_LOGO_URL`, `PDS_PRIVACY_POLICY_URL`, `PDS_SUPPORT_URL`, `PDS_TERMS_OF_SERVICE_URL`, `PDS_CONTACT_EMAIL_ADDRESS` | Public links, image and contact address. |
| `PDS_ACCEPTING_REPO_IMPORTS`, `PDS_MAX_REPO_IMPORT_SIZE`, `PDS_BLOB_UPLOAD_LIMIT` | Preserve import policy. Clamp byte limits as described above. |
| `PDS_DEV_MODE`, `PDS_DISABLE_SSRF_PROTECTION` | Reject enabled values on public Workers. Omit disabled values. |
| `PDS_HCAPTCHA_SITE_KEY`, `PDS_HCAPTCHA_SECRET_KEY`, `PDS_HCAPTCHA_TOKEN_SALT` | Require all three together. Only the site key is public. |
| `PDS_OAUTH_TRUSTED_CLIENTS` | Preserve the list of public HTTPS clients. |
| `PDS_PRIMARY_COLOR`, `PDS_ERROR_COLOR`, `PDS_WARNING_COLOR`, `PDS_INFO_COLOR`, `PDS_SUCCESS_COLOR`, `PDS_BACKGROUND_LIGHT_URL`, `PDS_BACKGROUND_DARK_URL` | Preserve OAuth branding. |
| `PDS_DATA_DIRECTORY`, `PDS_ACCOUNT_DB_LOCATION`, `PDS_SEQUENCER_DB_LOCATION`, `PDS_DID_CACHE_DB_LOCATION`, `PDS_ACTOR_STORE_DIRECTORY` | Omit host paths. SQLite Durable Objects hold directory, sequence, cache and per-actor data. Stage the snapshot as above. |
| `PDS_SQLITE_DISABLE_WAL_AUTO_CHECKPOINT`, `PDS_SQLITE_SYNCHRONOUS_FULL`, `PDS_ACTOR_STORE_CACHE_SIZE` | Omit host SQLite and process cache controls. |
| `PDS_BLOBSTORE_DISK_LOCATION`, `PDS_BLOBSTORE_DISK_TMP_LOCATION` | Stage under `blocks/` and `blocks/tempt/`. The live Worker uses R2. |
| `PDS_BLOBSTORE_S3_BUCKET`, `PDS_BLOBSTORE_S3_ENDPOINT`, `PDS_BLOBSTORE_S3_ACCESS_KEY_ID`, `PDS_BLOBSTORE_S3_SECRET_ACCESS_KEY`, `PDS_BLOBSTORE_S3_PRESIGNED_DOWNLOADS` | Omit original S3 configuration including credentials. Use `--bucket` for R2. Reconfigure optional [presigned downloads](storage.md) with separate R2 credentials. |
| `PDS_BLOBSTORE_S3_REGION`, `PDS_BLOBSTORE_S3_FORCE_PATH_STYLE`, `PDS_BLOBSTORE_S3_UPLOAD_TIMEOUT_MS`, `PDS_BLOBSTORE_S3_REQUEST_TIMEOUT_MS` | Omit AWS SDK transport options. |
| `PDS_DID_PLC_URL`, `PDS_DID_CACHE_STALE_TTL`, `PDS_DID_CACHE_MAX_TTL`, `PDS_ID_RESOLVER_TIMEOUT`, `PDS_RECOVERY_DID_KEY` | Preserve PLC endpoint, cache periods, timeout and public recovery key. |
| `PDS_SERVICE_HANDLE_DOMAINS`, `PDS_HANDLE_BACKUP_NAMESERVERS`, `PDS_ENABLE_DID_DOC_WITH_SESSION` | Preserve dotted handle suffixes, resolver list and session document policy. Default routes use those suffixes. |
| `PDS_ENTRYWAY_URL`, `PDS_ENTRYWAY_API_URL`, `PDS_ENTRYWAY_DID`, `PDS_ENTRYWAY_JWT_VERIFY_KEY_K256_PUBLIC_KEY_HEX`, `PDS_ENTRYWAY_PLC_ROTATION_KEY`, `PDS_ENTRYWAY_REQUIRE_SERVICE_AUTH` | Preserve Entryway configuration. Supply URL, DID, JWT verification key and public PLC rotation DID together. |
| `PDS_ENTRYWAY_ADMIN_TOKEN` | Private binding. When absent the PDS uses the admin password. |
| `PDS_INVITE_REQUIRED`, `PDS_INVITE_INTERVAL`, `PDS_INVITE_EPOCH` | Require invites. Preserve interval and epoch. |
| `PDS_EMAIL_FROM_ADDRESS`, `PDS_MODERATION_EMAIL_ADDRESS`, `PDS_EMAIL_DISABLE_CONFIRMATION_LINK` | Select senders as above. Preserve confirmation-link policy. |
| `PDS_EMAIL_SMTP_URL`, `PDS_MODERATION_EMAIL_SMTP_URL` | Omit by default. `--keep-smtp` retains supplied TLS submission URLs as private bindings. |
| `PDS_MAX_SUBSCRIPTION_BUFFER`, `PDS_REPO_BACKFILL_LIMIT_MS` | Preserve subscription configuration. Check Worker limits when sizing backfills. |
| `PDS_BSKY_APP_VIEW_URL`, `PDS_BSKY_APP_VIEW_DID`, `PDS_BSKY_APP_VIEW_CDN_URL_PATTERN` | Supply AppView URL and DID together. Preserve optional CDN pattern. |
| `PDS_BSKY_APP_VIEW_MAX_REQUESTS_PER_SECOND`, `PDS_BSKY_APP_VIEW_MAX_CONCURRENT_REQUESTS`, `PDS_BSKY_APP_VIEW_MAX_QUEUED_REQUESTS`, `PDS_BSKY_APP_VIEW_MAX_QUEUE_MS` | Shared AppView limits in the Federation Durable Object. |
| `PDS_BSKY_CHAT_DID`, `PDS_BSKY_CHAT_URL` | Supply both together for a [dedicated Chat service](#optional-chat-service). Fresh configurations leave both unset. |
| `PDS_MOD_SERVICE_URL`, `PDS_MOD_SERVICE_DID`, `PDS_REPORT_SERVICE_URL`, `PDS_REPORT_SERVICE_DID` | Preserve moderation and report services. Supply each URL with its DID. |
| `PDS_RATE_LIMITS_ENABLED`, `PDS_DISABLE_IP_RATE_LIMITS` | Require rate limits and refuse to disable IP checks. |
| `PDS_RATE_LIMIT_BYPASS_KEY`, `PDS_RATE_LIMIT_BYPASS_IPS` | Private bindings. Confirm that any inherited exceptions are still needed. |
| `PDS_REDIS_SCRATCH_ADDRESS`, `PDS_REDIS_SCRATCH_PASSWORD` | Drop host Redis settings. Durable Objects coordinate shared runtime state. |
| `PDS_CRAWLERS` | Preserve the list of public crawler endpoints. |
| `PDS_DPOP_SECRET`, `PDS_JWT_SECRET`, `PDS_ADMIN_PASSWORD` | Preserve as secrets. JWT and admin credentials are required. An omitted DPoP secret on import stays unset and the Worker derives it from the actor encryption secret. |
| `PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX`, `PDS_PLC_ROTATION_KEY_KMS_KEY_ID` | Require exactly one provider. Preserve the private secp256k1 key as a secret or retain the public KMS key ID. |
| `PDS_USE_SYSTEM_DNS_LOOKUP`, `PDS_PROXY_ALLOW_HTTP2` | Omit host DNS and protocol preferences. The edge controls these transports. |
| `PDS_FETCH_MAX_RESPONSE_SIZE`, `PDS_PROXY_HEADERS_TIMEOUT`, `PDS_PROXY_BODY_TIMEOUT`, `PDS_PROXY_MAX_RESPONSE_SIZE`, `PDS_PROXY_MAX_RETRIES`, `PDS_PROXY_PREFER_COMPRESSED` | Preserve fetch and proxy controls. |
| `PDS_LEXICON_AUTHORITY_DID` | Preserve lexicon authority. |
| `PDS_SPACES_MIGRATION`, `PDS_SPACES_MIGRATION_PUBLISH_INTERVAL_MS`, `PDS_SPACES_MIGRATION_JITTER_WINDOW_MS`, `PDS_SPACES_MIGRATION_SWEEP_INTERVAL_MS` | Preserve explicit migration state and timing. The default initial jitter is zero, matching the distribution. See [scheduled jobs](jobs.md). |

The distribution also recognizes `PDS_UNSAFE_DISABLE_INVITE_CODES`. The converter rejects enabling it. For [KMS](federation.md), include `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION` and any `AWS_SESSION_TOKEN` in the private input. They become Worker secrets. `AWS_DEFAULT_REGION` is accepted as a fallback and normalized to `AWS_REGION`. No credentials are read from host profiles. The converter generates `PDS_KEY_ENCRYPTION_SECRET` and `PDS_MAINTENANCE_SECRET` as 32 random bytes in hex unless they already exist in the input. Keep the encryption key stable for the lifetime of the stored data.

Run `node --test test/configure.test.mjs` after a build. The suite checks the inventory against the pinned reader, validates synthetic manifests, runs an isolated CLI dry run, starts the assembled Worker with generated settings and checks the import identity proof.

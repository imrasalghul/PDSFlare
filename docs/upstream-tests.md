# Upstream test inventory

The pinned release has 144 suites in these four groups. Three underscore-prefixed fixture modules contain setup code. They are excluded from the suite count.

**Direct** means the unmodified test file runs against the Worker with the [network and storage fixtures](../test/upstream/README.md). **Related** links to local tests for the feature or its platform replacement. The original file is skipped in this case. **Native and related** runs the original test in the [native reference suite](../test/native-units.mjs) and uses the linked tests to check the corresponding Worker behavior. A related link does not certify every assertion in the upstream file. In particular, the platform replaces local filesystem flags, Redis failure behavior and in-process instrumentation.

The upstream server suite skips its unavailable-database test. The [Worker outage test](../test/phase.test.mjs) injects a storage failure and checks the 503 response separately.

Run `npm run verify` for the source checks, native units and core Worker suites. Run `npm ci --prefix test/network --ignore-scripts --no-audit` and `npm run test:network` for the loopback network suites. The names below are relative to the indicated directory in the [pinned source](https://github.com/bluesky-social/atproto/tree/348394af9110f42261299c8d15267286eaa716ee/packages).

## PDS integration (78)

`packages/pds/tests/`

| Suite | Execution | Evidence |
| --- | --- | --- |
| `account-deactivation.test.ts` | Related | [accounts](../test/accounts.test.mjs), [auth-accounts](../test/auth-accounts.test.mjs) |
| `account-deletion.test.ts` | Related | [accounts](../test/accounts.test.mjs), [auth-accounts](../test/auth-accounts.test.mjs) |
| `account-manager.rate-limits.reset-password.test.ts` | Related | [auth-accounts](../test/auth-accounts.test.mjs), [accounts](../test/accounts.test.mjs) |
| `account-manager.rate-limits.sign-in.test.ts` | Related | [auth-accounts](../test/auth-accounts.test.mjs), [accounts](../test/accounts.test.mjs) |
| `account-manager.test.ts` | Related | [accounts](../test/accounts.test.mjs), [auth-accounts](../test/auth-accounts.test.mjs) |
| `account-migration.test.ts` | Related | [transfer](../test/transfer.test.mjs), [migration](../test/migration.test.mjs) |
| `account-status.test.ts` | Related | [accounts](../test/accounts.test.mjs), [auth-accounts](../test/auth-accounts.test.mjs) |
| `account.test.ts` | Direct | [Vitest](../test/upstream/config.mjs) |
| `app-passwords.test.ts` | Direct | [Vitest](../test/upstream/config.mjs) |
| `auth.test.ts` | Direct | [Vitest](../test/upstream/config.mjs) |
| `blob-deletes.test.ts` | Direct | [Vitest](../test/upstream/config.mjs) |
| `create-post.test.ts` | Direct | [Vitest](../test/upstream/config.mjs) |
| `crud.test.ts` | Direct | [Vitest](../test/upstream/config.mjs) |
| `email-auth-factor.test.ts` | Direct | [Vitest](../test/upstream/config.mjs) |
| `email-confirmation.test.ts` | Direct | [Vitest](../test/upstream/config.mjs) |
| `entryway-api-url.test.ts` | Related | [auth-accounts](../test/auth-accounts.test.mjs), [auth-oauth](../test/auth-oauth.test.mjs) |
| `entryway-migration.test.ts` | Related | [auth-accounts](../test/auth-accounts.test.mjs), [auth-oauth](../test/auth-oauth.test.mjs) |
| `entryway-relay-logging.test.ts` | Related | [auth-accounts](../test/auth-accounts.test.mjs), [auth-oauth](../test/auth-oauth.test.mjs) |
| `entryway-relay.test.ts` | Related | [auth-accounts](../test/auth-accounts.test.mjs), [auth-oauth](../test/auth-oauth.test.mjs) |
| `entryway-service-auth.test.ts` | Related | [auth-accounts](../test/auth-accounts.test.mjs), [auth-oauth](../test/auth-oauth.test.mjs) |
| `entryway-spaces-migration.test.ts` | Related | [auth-accounts](../test/auth-accounts.test.mjs), [auth-oauth](../test/auth-oauth.test.mjs) |
| `entryway.test.ts` | Related | [auth-accounts](../test/auth-accounts.test.mjs), [auth-oauth](../test/auth-oauth.test.mjs) |
| `file-uploads.test.ts` | Related | [storage-http](../test/storage-http.test.mjs), [storage](../test/storage.test.mjs), [storage-migration](../test/storage-migration.test.mjs) |
| `forward-compatible-migrations.test.ts` | Related | [migration](../test/migration.test.mjs), [phase](../test/phase.test.mjs), [writes](../test/writes.test.mjs) |
| `get-service-auth.test.ts` | Direct | [Vitest](../test/upstream/config.mjs) |
| `handles.test.ts` | Related | [accounts](../test/accounts.test.mjs), [federation](../test/federation.test.mjs) |
| `import-repo.test.ts` | Direct | [Vitest](../test/upstream/config.mjs) |
| `invite-codes.test.ts` | Direct | [Vitest](../test/upstream/config.mjs) |
| `invites-admin.test.ts` | Direct | [Vitest](../test/upstream/config.mjs) |
| `kem-key-accounts.test.ts` | Related | [accounts](../test/accounts.test.mjs), [auth-accounts](../test/auth-accounts.test.mjs) |
| `moderation.test.ts` | Direct | [Vitest](../test/upstream/config.mjs) |
| `moderator-auth.test.ts` | Direct | [Vitest](../test/upstream/config.mjs) |
| `oauth-deactivation.test.ts` | Related | [auth-oauth](../test/auth-oauth.test.mjs) |
| `oauth-lexicon.test.ts` | Direct | [Vitest](../test/upstream/config.mjs) |
| `oauth.test.ts` | Related | [auth-oauth](../test/auth-oauth.test.mjs) |
| `plc-operations.test.ts` | Related | [accounts](../test/accounts.test.mjs), [federation](../test/federation.test.mjs) |
| `plc-rotation-key-override.test.ts` | Related | [accounts](../test/accounts.test.mjs), [federation](../test/federation.test.mjs) |
| `preferences.test.ts` | Direct | [Vitest](../test/upstream/config.mjs) |
| `proxied/admin.test.ts` | Direct | [Local network](../test/network/config.mjs) |
| `proxied/appview-limit-metrics.test.ts` | Direct | [Local network](../test/network/config.mjs) |
| `proxied/appview-limit.test.ts` | Direct | [Local network](../test/network/config.mjs) |
| `proxied/decompression-bound.test.ts` | Direct | [Local network](../test/network/config.mjs) |
| `proxied/feedgen.test.ts` | Direct | [Local network](../test/network/config.mjs) |
| `proxied/notif.test.ts` | Direct | [Local network](../test/network/config.mjs) |
| `proxied/procedures.test.ts` | Direct | [Local network](../test/network/config.mjs) |
| `proxied/proxy-catchall.test.ts` | Direct | [Local network](../test/network/config.mjs) |
| `proxied/proxy-header.test.ts` | Direct | [Local network](../test/network/config.mjs) |
| `proxied/proxy-oauth-aud.test.ts` | Direct | [Local network](../test/network/config.mjs) |
| `proxied/read-after-write.test.ts` | Direct | [Local network](../test/network/config.mjs) |
| `proxied/views.test.ts` | Direct | [Local network](../test/network/config.mjs) |
| `races.test.ts` | Related | [accounts](../test/accounts.test.mjs), [writes](../test/writes.test.mjs), [outbox](../test/outbox.test.mjs) |
| `rate-limits.test.ts` | Related | [auth-accounts](../test/auth-accounts.test.mjs), [accounts](../test/accounts.test.mjs) |
| `recovery.test.ts` | Related | [ops](../test/ops.test.mjs) |
| `redis-fail-open.test.ts` | Related | [auth-accounts](../test/auth-accounts.test.mjs), [accounts](../test/accounts.test.mjs) |
| `sequencer.test.ts` | Related | [sync](../test/sync.test.mjs), [frames](../test/frames.test.mjs), [outbox](../test/outbox.test.mjs) |
| `server.test.ts` | Direct | [Vitest](../test/upstream/config.mjs) |
| `session-and-preferences-contract.test.ts` | Direct | [Vitest](../test/upstream/config.mjs) |
| `space/access.test.ts` | Direct | [Vitest](../test/upstream/config.mjs) |
| `space/auth.test.ts` | Direct | [Vitest](../test/upstream/config.mjs) |
| `space/migration.test.ts` | Direct | [Vitest](../test/upstream/config.mjs) |
| `space/notifications.test.ts` | Related | [jobs](../test/jobs.test.mjs), [migration](../test/migration.test.mjs) |
| `space/policy.test.ts` | Direct | [Vitest](../test/upstream/config.mjs) |
| `space/records.test.ts` | Direct | [Vitest](../test/upstream/config.mjs) |
| `space/registration.test.ts` | Direct | [Vitest](../test/upstream/config.mjs) |
| `space/sync.test.ts` | Direct | [Vitest](../test/upstream/config.mjs) |
| `spaces-migration-health.test.ts` | Related | [jobs](../test/jobs.test.mjs), [migration](../test/migration.test.mjs) |
| `spaces-migration-pre-spaces-boot.test.ts` | Related | [jobs](../test/jobs.test.mjs), [migration](../test/migration.test.mjs) |
| `spaces-migration-publisher.test.ts` | Related | [jobs](../test/jobs.test.mjs), [migration](../test/migration.test.mjs) |
| `spaces-migration-recount.test.ts` | Related | [jobs](../test/jobs.test.mjs), [migration](../test/migration.test.mjs) |
| `spaces-migration-sweep.test.ts` | Related | [jobs](../test/jobs.test.mjs), [migration](../test/migration.test.mjs) |
| `sqlite-synchronous.test.ts` | Related | [migration](../test/migration.test.mjs), [phase](../test/phase.test.mjs), [writes](../test/writes.test.mjs) |
| `ssrf.test.ts` | Related | [accounts](../test/accounts.test.mjs), [federation](../test/federation.test.mjs) |
| `sync/firehose.test.ts` | Related | [sync](../test/sync.test.mjs), [frames](../test/frames.test.mjs), [outbox](../test/outbox.test.mjs) |
| `sync/invertible-ops.test.ts` | Direct | [Vitest](../test/upstream/config.mjs) |
| `sync/list.test.ts` | Direct | [Vitest](../test/upstream/config.mjs) |
| `sync/subscribe-repos.test.ts` | Direct | [Vitest](../test/upstream/config.mjs) |
| `sync/sync.test.ts` | Direct | [Vitest](../test/upstream/config.mjs) |
| `takedown-appeal.test.ts` | Related | [accounts](../test/accounts.test.mjs), [auth-accounts](../test/auth-accounts.test.mjs) |

## PDS units (34)

`packages/pds/src/`

| Suite | Execution | Evidence |
| --- | --- | --- |
| `account-deleter.test.ts` | Native and related | [accounts](../test/accounts.test.mjs), [auth-accounts](../test/auth-accounts.test.mjs) |
| `account-manager/helpers/account.test.ts` | Native and related | [accounts](../test/accounts.test.mjs), [auth-accounts](../test/auth-accounts.test.mjs) |
| `account-manager/helpers/email-auth-factor.test.ts` | Native and related | [accounts](../test/accounts.test.mjs), [auth-accounts](../test/auth-accounts.test.mjs) |
| `account-manager/helpers/revoked-space-credential.test.ts` | Native and related | [routes](../test/routes.test.mjs), [storage-import](../test/storage-import.test.mjs), [jobs](../test/jobs.test.mjs) |
| `actor-store/actor-store.test.ts` | Native and related | [storage](../test/storage.test.mjs), [migration](../test/migration.test.mjs) |
| `actor-store/blob/transactor.test.ts` | Native and related | [storage-http](../test/storage-http.test.mjs), [storage](../test/storage.test.mjs), [storage-migration](../test/storage-migration.test.mjs) |
| `actor-store/db/migrations/schema.test.ts` | Native and related | [storage](../test/storage.test.mjs), [migration](../test/migration.test.mjs) |
| `actor-store/repo/transactor.test.ts` | Native and related | [writes](../test/writes.test.mjs), [routes](../test/routes.test.mjs) |
| `actor-store/space/queries.test.ts` | Native and related | [routes](../test/routes.test.mjs), [storage-import](../test/storage-import.test.mjs), [jobs](../test/jobs.test.mjs) |
| `actor-store/space/transactor.test.ts` | Native and related | [routes](../test/routes.test.mjs), [storage-import](../test/storage-import.test.mjs), [jobs](../test/jobs.test.mjs) |
| `actor-store/space/uri-range.test.ts` | Native and related | [routes](../test/routes.test.mjs), [storage-import](../test/storage-import.test.mjs), [jobs](../test/jobs.test.mjs) |
| `api/com/atproto/space/sync-metrics.test.ts` | Native and related | [metrics](../test/metrics.test.mjs) |
| `api/com/atproto/sync/subscribeRepos.test.ts` | Native and related | [sync](../test/sync.test.mjs), [frames](../test/frames.test.mjs), [outbox](../test/outbox.test.mjs) |
| `client-attestation-verifier.test.ts` | Native and related | [auth-attestation](../test/auth-attestation.test.mjs) |
| `config/config.test.ts` | Native and related | [configure](../test/configure.test.mjs), [phase](../test/phase.test.mjs) |
| `db/db.test.ts` | Native and related | [migration](../test/migration.test.mjs), [phase](../test/phase.test.mjs), [writes](../test/writes.test.mjs) |
| `db/migrator.test.ts` | Native and related | [migration](../test/migration.test.mjs), [phase](../test/phase.test.mjs), [writes](../test/writes.test.mjs) |
| `disk-blobstore.test.ts` | Native and related | [storage-http](../test/storage-http.test.mjs), [storage](../test/storage.test.mjs), [storage-migration](../test/storage-migration.test.mjs) |
| `error.test.ts` | Native and related | [differential](../test/differential.test.mjs), [routes](../test/routes.test.mjs) |
| `events.test.ts` | Native and related | [metrics](../test/metrics.test.mjs) |
| `handle/index.test.ts` | Native and related | [accounts](../test/accounts.test.mjs), [federation](../test/federation.test.mjs) |
| `mailer/index.test.ts` | Native and related | [accounts](../test/accounts.test.mjs), [federation-services](../test/federation-services.test.mjs) |
| `pipethrough.test.ts` | Native and related | [federation](../test/federation.test.mjs), [routes](../test/routes.test.mjs), [chat](../test/chat.test.mjs) |
| `proxy-limiter.test.ts` | Native and related | [federation](../test/federation.test.mjs), [routes](../test/routes.test.mjs), [chat](../test/chat.test.mjs) |
| `rate-limits.test.ts` | Native and related | [auth-accounts](../test/auth-accounts.test.mjs), [accounts](../test/accounts.test.mjs) |
| `replay-store.test.ts` | Native and related | [auth-accounts](../test/auth-accounts.test.mjs), [accounts](../test/accounts.test.mjs) |
| `repo/prepare.test.ts` | Native and related | [writes](../test/writes.test.mjs), [routes](../test/routes.test.mjs) |
| `sequencer/db/index.test.ts` | Native and related | [sync](../test/sync.test.mjs), [frames](../test/frames.test.mjs), [outbox](../test/outbox.test.mjs) |
| `spaces-migration/pacing.test.ts` | Native and related | [jobs](../test/jobs.test.mjs), [migration](../test/migration.test.mjs) |
| `spaces-migration/progress.test.ts` | Native and related | [jobs](../test/jobs.test.mjs), [migration](../test/migration.test.mjs) |
| `spaces-migration/scope.test.ts` | Native and related | [jobs](../test/jobs.test.mjs), [migration](../test/migration.test.mjs) |
| `util/did-rkey.test.ts` | Native and related | [routes](../test/routes.test.mjs), [storage-import](../test/storage-import.test.mjs), [jobs](../test/jobs.test.mjs) |
| `util/ip.test.ts` | Native and related | [accounts](../test/accounts.test.mjs), [federation](../test/federation.test.mjs) |
| `util/timing-safe.test.ts` | Native and related | [auth-accounts](../test/auth-accounts.test.mjs), [accounts](../test/accounts.test.mjs) |

## OAuth provider (19)

`packages/oauth/oauth-provider/src/`

| Suite | Execution | Evidence |
| --- | --- | --- |
| `account/account-manager.test.ts` | Related | [auth-oauth](../test/auth-oauth.test.mjs) |
| `account/login-hint.test.ts` | Related | [auth-oauth](../test/auth-oauth.test.mjs) |
| `customization/build-customization-coep.test.ts` | Related | [auth-oauth](../test/auth-oauth.test.mjs) |
| `customization/build-customization-csp.test.ts` | Related | [auth-oauth](../test/auth-oauth.test.mjs) |
| `customization/build-customization-css.test.ts` | Related | [auth-oauth](../test/auth-oauth.test.mjs) |
| `hcaptcha/hcaptcha-manager.test.ts` | Related | [auth-oauth](../test/auth-oauth.test.mjs) |
| `lexicon/lexicon-manager.test.ts` | Related | [auth-oauth](../test/auth-oauth.test.mjs) |
| `lib/csp/index.test.ts` | Related | [auth-oauth](../test/auth-oauth.test.mjs) |
| `lib/http/stream.test.ts` | Related | [auth-oauth](../test/auth-oauth.test.mjs) |
| `lib/redis.test.ts` | Related | [auth-oauth](../test/auth-oauth.test.mjs) |
| `oauth-provider-safe-fetch.test.ts` | Native and related | [auth-oauth](../test/auth-oauth.test.mjs) |
| `oauth-provider.test.ts` | Related | [auth-oauth](../test/auth-oauth.test.mjs) |
| `rate-limit/rate-limit-manager.test.ts` | Related | [auth-oauth](../test/auth-oauth.test.mjs) |
| `request/request-manager.test.ts` | Related | [auth-oauth](../test/auth-oauth.test.mjs) |
| `router/account-api-rate-limits.test.ts` | Related | [auth-oauth](../test/auth-oauth.test.mjs) |
| `router/consent-approved-scopes.test.ts` | Related | [auth-oauth](../test/auth-oauth.test.mjs) |
| `router/consent-terms.test.ts` | Related | [auth-oauth](../test/auth-oauth.test.mjs) |
| `router/create-authorization-page-middleware.test.ts` | Related | [auth-oauth](../test/auth-oauth.test.mjs) |
| `token/token-manager.test.ts` | Related | [auth-oauth](../test/auth-oauth.test.mjs) |

## XRPC server (13)

`packages/xrpc-server/tests/`

| Suite | Execution | Evidence |
| --- | --- | --- |
| `auth.test.ts` | Related | [differential](../test/differential.test.mjs), [routes](../test/routes.test.mjs) |
| `bodies.test.ts` | Related | [differential](../test/differential.test.mjs), [routes](../test/routes.test.mjs) |
| `errors.test.ts` | Related | [differential](../test/differential.test.mjs), [routes](../test/routes.test.mjs) |
| `frames.test.ts` | Related | [sync](../test/sync.test.mjs), [frames](../test/frames.test.mjs), [outbox](../test/outbox.test.mjs) |
| `ipld.test.ts` | Related | [differential](../test/differential.test.mjs), [routes](../test/routes.test.mjs) |
| `parameters.test.ts` | Related | [differential](../test/differential.test.mjs), [routes](../test/routes.test.mjs) |
| `parsing.test.ts` | Related | [differential](../test/differential.test.mjs), [routes](../test/routes.test.mjs) |
| `procedures.test.ts` | Related | [differential](../test/differential.test.mjs), [routes](../test/routes.test.mjs) |
| `queries.test.ts` | Related | [differential](../test/differential.test.mjs), [routes](../test/routes.test.mjs) |
| `rate-limiter.test.ts` | Related | [auth-accounts](../test/auth-accounts.test.mjs), [accounts](../test/accounts.test.mjs) |
| `responses.test.ts` | Related | [differential](../test/differential.test.mjs), [routes](../test/routes.test.mjs) |
| `stream.test.ts` | Related | [storage-http](../test/storage-http.test.mjs), [storage](../test/storage.test.mjs), [storage-migration](../test/storage-migration.test.mjs) |
| `subscriptions.test.ts` | Related | [sync](../test/sync.test.mjs), [frames](../test/frames.test.mjs), [outbox](../test/outbox.test.mjs) |

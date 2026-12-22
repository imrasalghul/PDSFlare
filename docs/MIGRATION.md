# Moving a native PDS to Workers

This procedure keeps the PDS hostname and existing identities. It moves all native databases, actor keys, reservations and blob bytes. It requires downtime for the final copy. It does not rotate a DID, ask users to migrate individually, change DNS automatically or copy a live database while writes continue.

**Keep one writer at a time.** The original PDS, its backups, the exported keys and all generated deployment profiles are sensitive. Use an encrypted volume outside the repository for the snapshot, profiles and rollback data. Keep the native release available until you have reopened a verified backup. Use a distinct deployment and empty private bucket for each rehearsal. Never point a rehearsal at an active PLC directory, crawler, sender or application service with real identities.

## 1. Inventory and rehearsal

1. Identify the native image, database paths and all effective settings, including environment overrides. Retain an exact private copy of the resolved `pds.env`. Preserve the hostname, service DID, signing keys, rotation key or KMS identity, JWT secret, DPoP secret when configured, handle domains, Entryway, AppView and moderator settings. Confirm access to any external KMS key. The [distribution at 8b29654](https://github.com/bluesky-social/pds/blob/8b29654df2c6b72e6bac7f8e4afada535528d888/service/package.json) ships `@atproto/pds` 0.7.1. This Worker runs [0.7.3](https://github.com/bluesky-social/atproto/tree/348394af9110f42261299c8d15267286eaa716ee/packages/pds). The [round-trip tests](../test/migration.test.mjs) import disposable snapshots from each version and reopen the backups on the corresponding native release after Worker writes.
2. Check capacity. Workers Paid and the domain's [request limit](https://developers.cloudflare.com/workers/platform/limits/#request-and-response-limits) are independent. Allow room for each SQLite object to grow below the [10 GB per-object limit](https://developers.cloudflare.com/durable-objects/platform/limits/). The shared sequencer can be the largest. Allow local disk for a second copy of the databases and a full rollback export. Include SQL operations, object requests, storage and test traffic in cost planning.
3. Rehearse with synthetic data using `npm ci` and `npm run verify`. For a rehearsal with a real snapshot, keep both the copy and the route private, block outbound production traffic and leave the rehearsal deployment in import or backup mode. Do not allow a second publisher or signup service for the production domain.
4. Check the access-controlled migration hostname and the eventual [proxied records for Worker routes](https://developers.cloudflare.com/workers/configuration/routing/routes/). Require HTTPS and bypass CDN caching for PDS API, authorization, discovery and maintenance traffic. Confirm the WebSocket upgrade reaches the Worker. Cover the canonical hostname and every hosted handle suffix. In a full zone, [Universal SSL covers the apex and one level](https://developers.cloudflare.com/ssl/edge-certificates/universal-ssl/limitations/). Coverage for `pds.example.com` does not imply coverage for `alice.pds.example.com`. Check the actual certificate for a hosted handle.
5. Enable Email Sending for both sender domains. The [native EMAIL binding](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/) is the default. The configuration importer drops legacy SMTP URLs by default and retains the sender addresses. See [configuration](configuration.md) for restrictions and the explicit TLS submission option.

## 2. Create a private import profile

The paths and names below are examples. Use a unique Worker name and bucket. Keep the profile directory names distinct. The phase command creates new files and refuses to overwrite previous profiles.

```sh
umask 077
export MOVE=/private/pds-move
export SNAPSHOT="$MOVE/snapshot"
export NATIVE_ENV="$MOVE/native/pds.env"
npx cf auth login
npx cf auth whoami
npm run configure -- import --env "$NATIVE_ENV" \
  --worker example-pds --bucket example-pds-blobs \
  --route 'move.example.com/*' --out "$MOVE/import" \
  --email accounts@example.com --moderation-email moderation@example.com
export PDSFLARE_CONFIG="$MOVE/import/.deployment.json"
npm run build
npx cf deploy --prebuilt --secrets-file "$MOVE/import/.secrets.json" --dry-run
```

Review the public file. Ensure the temporary route is the only route, the canonical hostname inside the PDS is unchanged, and only the intended account and bucket are selected. The converter writes owner-only secret files. Back up `PDS_KEY_ENCRYPTION_SECRET` independently. It protects the actor signing keys, KEM keys, outstanding reservations and pending PLC operations. A changed key prevents directory startup.

The following commands **create paid resources**. The Worker returns 503 for normal traffic during import. Only a request with the independent maintenance bearer secret can enter the transfer protocol. If deploying behind an additional access policy, ensure the operator's machine can reach the route over HTTPS without an interactive redirect.

```sh
npx cf r2 buckets create --name example-pds-blobs
npx cf deploy --prebuilt --secrets-file "$MOVE/import/.secrets.json"
export PDS_ORIGIN=https://move.example.com
curl --silent --show-error --output /dev/null --write-out '%{http_code}\n' "$PDS_ORIGIN/xrpc/_health"
```

## 3. Stop writes and copy the data

Take the native service out of rotation. Stop signup, writes and automatic updates. Drain in-flight requests. On 0.7.2 and later, let the [account deletion sweep](https://github.com/bluesky-social/atproto/blob/348394af9110f42261299c8d15267286eaa716ee/packages/pds/src/account-deleter.ts) finish while the native process is still running. It normally waits at least ten minutes after hiding an account before removing its data. Check failed cleanup in the native logs, including S3 list and delete permissions where applicable.

Then stop all processes writing to the native volume, including background jobs. Preserve an immutable backup before making the offline working copy. Copy the SQLite WAL companions, if present, from the same point in time. Include the entire actor tree. The importer accepts absent or empty `actors/deleted/` and `actors/removing/` directories. **Any entry in either directory blocks import**, including an empty subdirectory named after a DID. These markers represent unfinished work. Keep them intact, finish cleanup on the isolated native host and take a new snapshot. Never omit the directories to bypass this check.

Use the following directory layout in `$SNAPSHOT`.

```text
account.sqlite
did_cache.sqlite
sequencer.sqlite
actors/<two-hex-shard>/<did>/store.sqlite
actors/<two-hex-shard>/<did>/key
actors/<two-hex-shard>/<did>/kem_key        (if present)
actors/<two-hex-shard>/<did>/did-op         (if present)
actors/reserved_keys/<name>
actors/reserved_kem_keys/<name>
actors/deleted/                           (empty if present)
actors/removing/                          (empty if present)
blocks/<did>/<cid>
blocks/tempt/<did>/<temporary-key>
blocks/quarantine/<did>/<cid>
```

Mirror custom native paths into this layout. For an S3-backed source, download a consistent copy of the objects before checking. Map `tmp/` to `blocks/tempt/` and `quarantine/` to `blocks/quarantine/`. Do not use a public CAR as a host backup. It lacks private account data and the blob bytes.

```sh
npm run migrate -- check "$SNAPSHOT"
npm run migrate -- import "$SNAPSHOT" "$NATIVE_ENV" --profile "$MOVE/import"
```

Compare both summaries. Keep the snapshot offline and unchanged. The importer runs migrations on disposable copies, checks SQLite integrity and schema, validates the signed root, traverses the repository tree, verifies the record index, hashes stored blocks and validates permanent, pending and quarantined blob data. It checks the target mode, canonical hostname, JWT, PLC setting and optional DPoP setting before writing. It copies row IDs, counters and sequence high-water marks and compares destination row checksums and key bytes. Database batches target 2 MiB or 256 rows. A single larger row travels alone. The importer rejects encoded rows of 8,000,000 bytes or more. Each large blob travels in 6 MiB parts with full readback. Source databases remain untouched.

A previously imported CAR may retain a commit signed by a former key and have a different local index revision. If signature checking reports this, verify the exact DID, commit CID and historical **public** signing key against trusted identity history and a known-good export. Supply a private JSON file mapping that DID to `{"cid":"<exact head CID>","key":"did:key:<historical public key>"}` using `--previous-signers FILE` on check, import and backup. Verification remains mandatory. Never use a guessed key or change the private key to match an old commit.

For older native databases, the importer runs the pinned upstream migrations on temporary copies. It keeps existing Kysely timestamps and assigns successive milliseconds after the last recorded migration to each new step. This preserves the order that Kysely checks on startup and gives repeated imports the same snapshot ID. Keep the original container and volume at their existing version. Test the upgraded export with the pinned native release before switching traffic.

**Interrupted transfer.** Rerun the same import with the identical snapshot, profile and Worker. A different input or a written destination is rejected. The directory unlocks last. Until then, startup and alarms stay fenced even if someone accidentally removes maintenance mode. The generated `PDS_REQUIRE_RESTORE=true` also prevents the migrated profile serving an empty replacement namespace. Do not remove this setting. If the source needs repair, keep the failed destination isolated and restart with a new empty destination after validating the repaired copy.

## 4. Verify the destination before cutover

For an independent copy of the result, enter backup mode on the same temporary route. A new maintenance token is generated for this phase.

```sh
npm run phase -- backup --from "$MOVE/import" --out "$MOVE/check"
export PDSFLARE_CONFIG="$MOVE/check/.deployment.json"
npm run build
npx cf deploy --prebuilt --secrets-file "$MOVE/check/.secrets.json" --dry-run
npx cf deploy --prebuilt --secrets-file "$MOVE/check/.secrets.json"
npm run migrate -- backup "$MOVE/rehearsal-export" "$NATIVE_ENV" --profile "$MOVE/check"
npm run migrate -- check "$MOVE/rehearsal-export"
```

Wait for the new deployment to propagate before using the new token. The CLI refuses a wrong mode or server identity. Before clearing `.incomplete`, it verifies the downloaded files and checks the directory counts, sequence and pending deletions again. This final check still requires a quiescent source. A failed download or check leaves the marker in place. Retry into a new empty path. Do not boot incomplete data. The backup excludes Worker-only alarms, counters and temporary replay caches. Finish any ongoing operator recovery before taking the final snapshot. If the Worker reports pending events, restore normal service in a controlled window and let the delivery queue drain before trying again.

Compare account counts, database rows, repository heads, key reservations, blob counts, bytes and subscription cursors. Validate the rollback data with the pinned native server in a network-isolated environment, using a further copy. Verify at least one existing session, password login, app password, private Space, preference, blob and signed repository where available. Protect the identity files throughout.

## 5. Activate the Worker

Ensure the native PDS is still stopped and cannot restart. Review every route. The command below derives the canonical host and wildcard routes from the configured service handle domains. For custom routing, replace `--canonical` with one or more explicit `--route 'HOST/*'` options.

```sh
npm run phase -- serve --from "$MOVE/check" --out "$MOVE/live" --canonical
export PDSFLARE_CONFIG="$MOVE/live/.deployment.json"
npm run build
npx cf deploy --prebuilt --secrets-file "$MOVE/live/.secrets.json" --dry-run
npx cf deploy --prebuilt --secrets-file "$MOVE/live/.secrets.json"
export PDS_ORIGIN=https://pds.example.com
curl --fail --silent --show-error "$PDS_ORIGIN/xrpc/_health"
curl --fail --silent --show-error "$PDS_ORIGIN/.well-known/oauth-authorization-server"
npm run admin -- account list --secrets "$MOVE/live/.secrets.json"
```

The serving profile omits maintenance access. A deployment can inherit a secret from the preceding version. After every return to service, run `npx cf workers secrets list --worker example-pds`. If the retired maintenance secret is still present, remove only that binding with `npx cf workers secrets delete PDS_MAINTENANCE_SECRET --worker example-pds`. Wait for the new version and recheck health. Verify that `/_pdsflare/migration` and `/_pdsflare/ops` both return 404.

In Entryway mode check protected-resource discovery at `/.well-known/oauth-protected-resource` and the configured issuer instead of the local authorization-server document. Remove the temporary route and access policy when retired. Keep the old origin inaccessible to direct writes.

Verify a hosted handle over HTTPS at `/.well-known/atproto-did`, DID resolution, login, refresh, an email challenge to a controlled address, a signed post with a photo, AppView visibility and WebSocket replay from the saved cursor. Confirm remote relay ingestion before relying on federation. Check [health and migration progress](jobs.md) and [monitoring](monitoring.md). Only use [request-crawl](admin.md) when ready to ask a relay to index the host. A same-host migration does not require a PLC endpoint change.

Check the host connection separately from the repository status. A relay can report active repositories while the host is offline. For a relay that supports `com.atproto.sync.getHostStatus`, query `/xrpc/com.atproto.sync.getHostStatus?hostname=pds.example.com` on that relay. If it is offline, request a crawl from the configured relay, then verify that the host is active and its sequence has caught up to the saved cursor.

## 6. Backup, rollback and upgrades

For a backup after activation, quiesce traffic, drain in-flight operations and let pending deliveries and account deletions finish. Use the same Worker name, namespace and bucket. Keep the production routes in maintenance until backup completes.

Maintenance pauses physical account removal. If a backup encounters a pending deletion, the Worker refuses the export. Leave the incomplete copy alone. Block new traffic, restore the serving profile on the same Worker and allow its cleanup alarms to finish. If a hidden store still has an account, review the failed deletion and resolve it before proceeding. Return to backup mode and export into a new empty path.

```sh
npm run phase -- backup --from "$MOVE/live" --out "$MOVE/backup-01"
export PDSFLARE_CONFIG="$MOVE/backup-01/.deployment.json"
npm run build
npx cf deploy --prebuilt --secrets-file "$MOVE/backup-01/.secrets.json"
npm run migrate -- backup "$MOVE/rollback-01" "$NATIVE_ENV" --profile "$MOVE/backup-01"
npm run migrate -- check "$MOVE/rollback-01"
```

- **Return to Workers** by rebuilding and deploying the saved serving profile. To run isolated recovery, derive an `ops` profile from the serving profile and follow the [operator guide](ops.md).
- **Revert before any edge writes** by isolating the Worker and restoring the known-good stopped native service, including its original configuration, routes and TLS setup. Check that the previous deployment cannot still write.
- **Revert after edge writes** using the latest verified rollback export. Restore it to a new native data directory with the original permissions, original environment, current identity credentials and matching storage paths. If the source used S3, reconcile objects to an empty bucket or configure the restored disk layout. Test off-network before switching routes. Keep the Worker in maintenance until native health, authentication, repository proofs and the relay cursor have been verified. Do not reuse a stale native copy or roll back only the account database.
- **Upgrade** by freezing the next distribution and lockfile, reviewing every changed adapter and adding forward-only, backward-readable schema upgrades. Preserve the five Durable Object classes and bucket. Rehearse on a new namespace and run `npm run verify`. The current schema initializes the pinned release. It does not auto-upgrade a future distribution or poll container registries.

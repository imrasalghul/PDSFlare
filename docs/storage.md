# Storage and repository imports

For a host move, use the [native migration CLI](../scripts/migrate.mjs) against a consistent, stopped copy of the original PDS. Start with `npm run build` and `npm run migrate -- check DIRECTORY`. Keep the original data and secrets until you have verified a restore. A public CAR contains repository data only. It omits account credentials, private keys, blob bytes, private Spaces and sequencer history.

## Identity and keys

The `DB` binding gives each DID its own SQLite Durable Object named `actor:<did>`. The actor schema comes from the pinned PDS migrations. The adapter uses upstream readers, writers and transactors for normal record, preference, blob and Spaces operations. Account and OAuth data, the sequencer and the DID cache live in separate objects.

Keep **`PDS_KEY_ENCRYPTION_SECRET`** as a stable Worker secret containing 32 random bytes encoded as 64 hexadecimal characters. Back it up separately. Changing it without re-encrypting the data prevents key recovery from the stored ciphertext. The original PDS rotation key and session secrets have separate purposes. See [accounts and OAuth](auth.md).

The actor stores its secp256k1 signing key, optional P-256 KEM key and pending PLC operation in AES-GCM envelopes. Each envelope binds the ciphertext to its DID and purpose. The directory stores signing and KEM reservations separately. Creation and reservation use SQLite uniqueness constraints. Concurrent KEM initialization returns the winning key, even for a migrated actor without a KEM key. Native imports accept an identical retry and reject conflicting key material. Protect native backups as private key material.

## Blob lifecycle

Bind a dedicated private R2 bucket as `BLOBS`. Disable public bucket access so the PDS can enforce record visibility and moderation. The key layout follows `@atproto/aws` 0.4.3. A DID remains literal, including percent escapes.

| Native disk path | R2 key | Purpose |
| --- | --- | --- |
| `blocks/tempt/<did>/<key>` | `tmp/<did>/<key>` | Pending upload |
| `blocks/<did>/<cid>` | `blocks/<did>/<cid>` | Stored content |
| `blocks/quarantine/<did>/<cid>` | `quarantine/<did>/<cid>` | Taken-down content |

Uploads stream through the upstream MIME, size and hash checks. Unknown-length bodies use a reusable 5 MiB buffer and [R2 multipart uploads](https://developers.cloudflare.com/r2/objects/upload-objects/) as needed. Native migration transfers large files in separate 6 MiB requests and verifies the R2 readback. Each DID owns its own objects even when two users upload identical bytes.

A public download requires a public blob link. A Spaces download requires access to that space and a link there. Ordinary record writes remove superseded links while keeping objects that a space still references. Public CAR replacement has different link behavior, described below. After a CAR or STAR import, upload the referenced blobs separately. The server detects their existing links and promotes them immediately.

The [actor Durable Object](../src/storage/blob-operations.ts) serializes final R2 copies and deletions for its DID. Promotion, quarantine and recovery stream the source into R2 with a checksum. After the actor transaction commits, cleanup checks the source version and current owner before deleting it. A restore that arrives during deletion waits its turn before copying. A transaction that loses a pending key to a competing upload retries with fresh blob metadata.

Background collection checks the blob table and both link tables. The actor pauses SQL calls during deletion. If collection finds an orphan, it also advances the actor revision so an overlapping transaction that already copied those bytes must repeat its promotion before committing. After [R2 rate limiting](https://developers.cloudflare.com/r2/platform/limits/), conditional operations check current ownership or reopen the source on every attempt. Explicit deletion and account removal keep their place in the queue through retries. Backup rejects an actor with an active blob operation.

R2 and SQLite cannot commit together. An interrupted move can leave an extra private copy, and a final cleanup failure can leave unreferenced bytes. Reconcile objects with the actor tables before removing them. Expiring all temporary objects on a schedule can also remove uploads clients still intend to attach. Keep the bucket exclusive to this PDS. External writers bypass the actor queue, and the migration CLI writes objects directly only during offline import.

Account deletion hides the actor, sequences a tombstone and removes account rows. The [actor deletion alarm](../src/storage/deletion.ts) normally waits at least ten minutes before purging all three R2 prefixes and the hidden store. A failed purge retries and the DID stays reserved during cleanup. A hidden store with surviving account rows requires investigation. Maintenance pauses cleanup and backups refuse pending deletions. See the [migration procedure](MIGRATION.md) for recovery steps.

By default downloads stream through the Worker. To enable one-minute public GET redirects, set `PDS_BLOBSTORE_S3_PRESIGNED_DOWNLOADS=true`, `PDS_BLOBSTORE_S3_BUCKET` to the bound bucket name, and `PDS_BLOBSTORE_S3_ENDPOINT` to its HTTPS R2 S3 API origin. Supply `PDS_BLOBSTORE_S3_ACCESS_KEY_ID` and `PDS_BLOBSTORE_S3_SECRET_ACCESS_KEY` as secrets with read access to that bucket. Configure [R2 CORS](https://developers.cloudflare.com/r2/buckets/cors/) for browser clients. Treat [presigned URLs](https://developers.cloudflare.com/r2/api/s3/presigned-urls/) as bearer credentials. HEAD and Spaces requests stay on the PDS. The Worker uses R2 bindings for storage, so AWS SDK region, path-style and network timeout options do not configure that transport.

## Public repository writes

The pinned `com.atproto.repo.applyWrites` handler accepts up to 200 operations and 1,000,000 bytes of JSON. The upstream transaction checks the requested commit, updates and signs the Merkle search tree and enforces a 2,000,000-byte limit on relevant blocks. For batches, the [write adapter](../src/writes/batch.ts) reads prior CIDs together and preloads the required tree paths by level. This prefetch stops at 16 levels or 4 MiB of cached data. Upstream code loads any remaining paths on demand.

The actor checks blob references before queuing the final block, record, backlink and blob changes. Writes to the same record retain input order. The [SQL driver](../src/driver.ts) submits these changes with the pending sequencer events in one transaction against the original actor revision. A conflict retries against the new revision. A stale explicit `swapCommit` returns `InvalidSwap`. A failed commit leaves no events to publish.

## Repository transfer

The [storage build plugin](../scripts/storage-plugin.mjs) preserves the upstream XRPC authorization and request limits. It adapts the archive readers and database writes to avoid retaining the entire archive in Worker memory.

| Operation | Behavior |
| --- | --- |
| `com.atproto.repo.importRepo` | Verify incoming CAR block CIDs, require one root, follow its Merkle search tree, reject repeated nodes, and index reachable records and backlinks. A diff can reuse unchanged blocks. Retain the original commit bytes and assign a fresh local index revision. |
| `com.atproto.space.importSpaceMeta` | Validate the authority, policy, section ordering, member entries and writers. Replace the configuration and writer set in one actor transaction. Import this before the authority's Spaces repo. |
| `com.atproto.space.importRepo` | Verify the complete STAR set hash before checking the account DID and space permissions. For an authority, check that the space exists. Require canonical record encoding. Reset the repo and old operation log. Regenerate published policy and membership records from the local configuration with their own revision and ordered operations. |
| `com.atproto.sync.getRepo`, `com.atproto.space.getRepo`, `com.atproto.space.exportSpaceMeta` | Stream key-ordered pages, budgeting payload bytes as well as row counts. Quiesce writes for a consistent multi-page backup. |

Each import stages rows under a random run ID. Batches target 1 MiB or 1,024 rows, with individual larger frames processed separately. Publication changes live tables atomically. A competing repository revision during a CAR or STAR upload causes the import to fail. Reconcile the newer data before retrying. Completed and rejected runs remove their staging rows. The next import for the actor reaps abandoned runs older than 24 hours.

**A public CAR replacement can leave an old blob public.** The [native importer](https://github.com/bluesky-social/atproto/blob/348394af9110f42261299c8d15267286eaa716ee/packages/pds/src/api/com/atproto/repo/importRepo.ts) adds blob links for created and updated records. It retains earlier links even if the replacement removes a record or drops an attachment. The Worker follows this behavior. The CID can remain in `sync.listBlobs` and the bytes can still be downloaded or supplied later. Use ordinary record operations for removing public references and verify the public download result. Treat any previously published bytes as public. Imports use the authenticated account's store and never read another actor's private objects by CID.

CAR block integrity checks do not establish that the current DID signing key authorized the imported root. A STAR import checks its set hash without authenticating a remote sync MAC. Use a trusted source and verify signed exports independently. The Worker rejects duplicate record paths even if a native importer accepts a malformed tree. A duplicated path has no unambiguous record index and would prevent the signed snapshot from passing verification.

## Capacity and validation

- A Free-zone request body is limited to **100 MB** even on Workers Paid. The PDS blob default of 300 MiB and settings `PDS_BLOB_UPLOAD_LIMIT` and `PDS_MAX_REPO_IMPORT_SIZE` cannot raise this [Cloudflare request limit](https://developers.cloudflare.com/workers/platform/limits/). The native CLI chunks transfers. Standard XRPC uploads remain single requests.
- [Durable Object limits](https://developers.cloudflare.com/durable-objects/platform/limits/) include 10 GB per SQLite object, 8 MB per row and 100 bound SQL parameters. Leave room for live tables, indexes and staging together. CAR frames above 7,995,904 bytes are rejected before buffering to reserve row overhead. STAR repo records retain the protocol's 1 MiB limit.
- Archive batching reduces memory use and database round trips. Large trees, many simultaneous imports, large ordinary write batches or a busy shared directory can still exhaust CPU, subrequest or storage budgets. Local Miniflare runs do not establish live Cloudflare capacity or R2 latency.

Run these checks with the pinned lockfile installed. The suites use temporary local databases and buckets, a local PLC fixture and disposable credentials.

```sh
npm run build
npm run typecheck
node --test --test-concurrency=1 test/storage*.test.mjs test/writes.test.mjs
PDS_ARCHIVE_TEST_RECORD_BYTES=81920 node --test test/storage-import.test.mjs
PDS_ARCHIVE_TEST_RECORD_COUNT=25000 PDS_ARCHIVE_TEST_RECORD_BYTES=180 node --test test/storage-import.test.mjs
```

The tests cover signed CAR and partial diff round trips, STAR and metadata round trips, malformed archives, competing writes, interrupted staging, encrypted keys and reservations, public and private downloads, takedown and recovery. The storage fixture pauses R2 deletes and injects throttling to exercise overlapping restores, new references, replacement uploads and account removal. The scale variants exercise roughly 86 MiB archives and 25,000 smaller records respectively.

The local HTTP suite sets `PDS_BLOB_UPLOAD_LIMIT=314572800` and streams a 300 MiB generated upload through workerd. It attaches the blob to a record, verifies the downloaded bytes against the CID and expects HTTP 413 for one additional byte. It also checks limits on gzip-decoded bytes and declared lengths. These requests bypass the live zone. The migration suite checks that pending uploads remain private and usable after transfer in each direction.

Run `node test/writes-profile.mjs` to measure 200 creates, updates and deletes through a temporary instrumented Worker. Set `PDS_WRITES_TEST_RECORD_BYTES=4660` for near-limit JSON or `PDS_WRITES_TEST_FILL_BATCHES=25` for 5,000 interleaved existing keys. Set `PDS_WRITES_TEST_BLOB=1` to attach a shared upload. The profiler counts SQL calls to the actor, statements submitted before binding splits and binary SQL argument bytes. These counts exclude event payloads and query results. It disables rate limits in the local fixture when preloading more than five batches.

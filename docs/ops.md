# Operator commands

The eight maintenance scripts from `@atproto/pds` run through a local Node CLI and an authenticated Worker endpoint. Normal service returns 404 for `/_pdsflare/ops`. In `ops` mode the Worker suspends ordinary HTTP traffic and scheduled jobs. Plan downtime and let existing requests finish.

**Take a verified backup before entering maintenance.** Replaying the sequencer can delete accounts and generate replacement actor keys. Publishing a PLC change affects the public identity of the account.

1. Configure the Worker with `PDS_MAINTENANCE_MODE` set to `ops` and a fresh `PDS_MAINTENANCE_SECRET` Worker secret containing 32 random bytes encoded as 64 lowercase hex characters. Retain all existing PDS bindings and production secrets.
2. Set `PDS_ORIGIN` to the canonical HTTPS origin in your operator shell. Supply the matching `PDS_MAINTENANCE_SECRET` through your secret manager. The CLI only permits HTTP on loopback and refuses redirects. Keep the token out of shell history and logs.
3. Run one command at a time. Preserve the JSON progress output, including the last completed cursor. The CLI exits unsuccessfully if any DID reports a failure.
4. Verify the affected identities, repository records and key publication. Remove the maintenance setting and secret, return the Worker to its normal configuration, then verify `/xrpc/_health` and account access.

Run `node scripts/ops.mjs --help` for the syntax. The commands below follow `node scripts/ops.mjs`.

| Arguments | Effect |
| --- | --- |
| `publish-identity DID [...]` | Emit an identity event for each specified DID. |
| `publish-identity-file FILE [DELAY_MS]` | Read newline-delimited DIDs locally and emit identity events. The default delay is 5 ms between requests. |
| `rebuild-repo DID --yes` | Reconstruct the repository's Merkle search tree from its record index, sign a new commit, update the account root and emit a sync event. |
| `rotate-keys DID [...] --yes` | Reconcile PLC signing and KEM verification methods with the keys the PDS already holds. Emit a commit, identity event and sync event. Requires `did:plc`. |
| `rotate-keys-file FILE [CONCURRENCY] --yes` | Read a local file and process the PLC DIDs. Default concurrency is 25. |
| `sequencer-recovery [AFTER_CURSOR [CONCURRENCY]] --yes` | Replay commit and account events after the supplied sequence number, starting at zero by default. Recreate lost actor stores, track new keys and record per-DID failures. Default concurrency is 10. |
| `recovery-repair-repos --yes` | Rebuild failed repositories and replay their sequencer events. A durable cursor records progress for each unresolved DID. |
| `rotate-keys-recovery [CONCURRENCY] --yes` | Publish local keys for recreated PLC actors. The Worker marks each successful DID as published. Default concurrency is 10. |

## Recovery sequence and limits

Restore the account directory, actor data, blobs and sequencer from a consistent backup first. Replay from the last verified sequence number. Review each reported failure, repair unresolved repositories and then reconcile any replacement PLC keys. A lost actor key cannot be derived from a public commit. The recovery process requires an authorized PLC rotation key to publish replacements. It cannot reconstruct missing account credentials, private Spaces data or blob content from public firehose events.

The CLI handles local files and explicit `--yes` confirmation in place of the container's terminal prompt. The Worker accepts a fixed command schema, with at most 25 DIDs per request and concurrency between 1 and 25. Recovery reads at most 25 applicable events per page, targeting 4 MiB per page and processing a larger event on its own. It preserves event order within a DID and waits for the current batch before returning a cursor. Rebuilds use the upstream in-memory tree algorithm, so a very large actor can exceed a single Worker's memory or CPU budget even with concurrency set to one.

The recovery tables `failed`, `new_account` and `pdsflare_repair` live in the sequencer Durable Object. They survive a Worker restart. Recreating an actor again marks the new keys for publication even if an earlier recovery already published keys for that DID. The normal database migration manifest omits these maintenance tables. Finish recovery before migrating to another namespace. After interruption, resume sequencer replay from the last completed cursor and rerun repair or pending rotation as appropriate. Inspect PLC and repository state after an interrupted update because those writes span separate services.

## Verification

Run `npm run build` and `node --test test/ops.test.mjs`. The local tests create a fixture actor, exercise all eight commands, remove the fixture actor store, recover it through signed sequencer events, reconcile both replacement keys with a local PLC fixture, replay a failed DID and verify the exact record CID after returning to ordinary service. No production account or PLC endpoint participates.

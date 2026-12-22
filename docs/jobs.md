# Account deletion, Spaces scheduling and recovery

The Workers build retains the upstream Spaces migration and notification handlers. The host normally launches them in `PDS.start()`, which also opens an HTTP listener. Workers serves HTTP separately, so `src/jobs` schedules the handlers explicitly.

## Setup

Keep the SQLite-backed `Jobs` class export and every-minute [Cron Trigger](https://developers.cloudflare.com/workers/configuration/cron-triggers/) in `cloudflare.config.ts`. The Worker uses the same-script namespace. Worker startup and scheduled events check that each active job has an alarm. They leave an existing deadline in place. Four named objects let the sweep and notification retries continue while PLC is slow.

| Object | Work | Durable state |
| --- | --- | --- |
| `deletions` | Checks up to 25 hidden actor stores per alarm, then checks for new work within one minute. | A private directory index, per-actor tombstone and alarm, plus a page cursor in the job object |
| `sweep` | Seeds missing account rows in pages of 40, opens each local actor store and ensures its KEM key exists. Runs at most ten accounts per alarm. | Page cursor in the object, migration progress and leases in the directory |
| `publisher` | Claims a due account, verifies the current PLC operation, publishes only when needed and sequences an identity update. | Start time, account leases and outcomes in the directory. Publisher status, PLC backoff and deadline in the object |
| `notifications` | Handles up to five repo retries and five syncer notices per alarm. Schedules an immediate follow-up for more due work. | Original retry rows and the notification lease in the directory |

`PDS_SPACES_MIGRATION` takes `enabled`, `disabled` or `complete`. The default is `enabled`. An entryway owns publication for its accounts, so a connected PDS only runs the local sweep. Both migration jobs stop when disabled or complete. Space notifications continue independently.

The [distribution](https://github.com/bluesky-social/pds/blob/8b29654df2c6b72e6bac7f8e4afada535528d888/Dockerfile#L37-L42) sets `PDS_SPACES_MIGRATION_JITTER_WINDOW_MS` to zero. The Worker uses that default and respects explicit values and an existing persisted start time. The sweep and publish defaults remain 25 ms and 4500 ms. OAuth priority bumps and newly seeded rows wake the publisher. Priority work can skip startup jitter, while PLC backpressure still pauses publication. Timing is a lower bound subject to scheduling and network latency.

## Account deletion and rollback

The [0.7.3 request handler](https://github.com/bluesky-social/atproto/blob/348394af9110f42261299c8d15267286eaa716ee/packages/pds/src/account-deleter.ts) hides the actor, sequences its tombstone and removes the account rows. It ignores a completely unknown DID. An orphan store must be unchanged for ten minutes. A hidden DID cannot be registered until cleanup finishes.

The [Worker adapter](../src/storage/deletion.ts) records a durable marker and arms an actor alarm. After at least ten minutes the alarm checks for surviving account rows, drains media operations, purges permanent, temporary and quarantined R2 objects, retires stale events and removes SQLite data. The independent directory job recovers lost alarms. A unique store identifier protects a recreated DID from old deliveries. These jobs also run when Spaces migration is disabled.

If a deletion stopped with the account still present, retry that deletion. If R2 or the directory is unavailable, restore access and let the alarms retry. A backup refuses pending deletion work. An interrupted export retains its `.incomplete` marker. Keep the current release running until all pending stores are removed before rolling back to a version without these handlers. Retain the same R2 bucket, Durable Object namespaces and credentials. See [deletion tests](../test/deletion.test.mjs) and [monitoring](monitoring.md).

## Delivery and retries

Repo updates still use the original immediate handler. When a send fails transiently, the upstream code records the retry, coalesces newer revisions and calculates its next due time. The Worker schedules an alarm at the stored deadline. Idle jobs check again within a minute to catch missed wakeups. Repo updates retain the upstream 24-hour retry window. Ordinary writer updates to active syncers are best effort. Syncers can detect a gap in `prevSpaceRev` and catch up through `listWriters`.

Space deletion and registration expiry need to survive the [post-response execution limit](https://developers.cloudflare.com/workers/runtime-apis/context/). The actor records each recipient and notice in a private SQLite outbox in the same transaction that deletes registrations or claims an expiry. The first writer update or removal after expiry records the corresponding space revision. For a suspended authority, incoming repo updates still advance the writer set and leave expiry claims for the first update after reactivation.

The actor arms an alarm before committing, then attempts to copy up to 25 notices into the original directory retry table. It acknowledges that page only after directory storage succeeds. Remaining pages use immediate alarms. The `notifications` job makes the first network attempt and applies the upstream 72-hour retry policy, including checking for renewal or recreation before sending. A deletion supersedes a queued expiry for the same space, endpoint and token. The first send may be delayed by alarm scheduling or an existing notification lease.

[Durable Object alarms](https://developers.cloudflare.com/durable-objects/api/alarms/) are delivered at least once. Uncaught failures receive platform retries. Startup and cron can restore missing alarms after those retries are exhausted. Worker deployments and isolate eviction preserve the SQLite data as long as the namespace is retained. An interrupted in-flight operation may wait for its lease to expire. Publication checks the live identity and the lease before updating PLC. A network timeout can still cause a duplicate notification, so receivers must tolerate redelivery.

The scheduler checks `PDS_MAINTENANCE_MODE` and the directory restore marker before each alarm. Jobs stay paused during backup and import and while an interrupted import remains incomplete. Keep maintenance enabled until the transfer completes. A native database export carries the PDS migration progress, leases and retry rows. Worker-specific alarm deadlines, backoff and page cursors reside in the Worker namespace and are rebuilt for a fresh deployment.

An actor with pending outbox rows refuses backup so the native export cannot silently omit recipients. If this happens, keep external writes stopped, return to serving mode with the same namespaces and allow the alarms to drain. Correct any directory storage errors, re-enter backup mode and restart the export. An outstanding network retry already in the directory can move with the native backup.

## Health and tests

`GET /xrpc/_health` reads the publisher's shared state and the upstream migration counters. A newly starting publisher may report `waiting` before its first alarm. During a PLC 429, 5xx or timeout it reports `backoff`. Once `complete`, the upstream endpoint reports the state only. Health also checks directory access. Investigate any sustained rise in `failing` or `sweepFailing` before marking a migration complete.

Build and run `node --test test/jobs.test.mjs` to exercise a cron-only startup, imported actor publication, a restart during PLC backoff, a previous notification owner, multiple due batches, service-auth verification and the interrupted-restore guard. The tests also interrupt a deletion handoff with 27 syncers, restart the Worker, verify backup refusal and recovery, and check expiry, deletion precedence and renewal. Tests use disposable local storage and service fixtures.

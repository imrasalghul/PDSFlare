# Prometheus monitoring

The production Worker can expose aggregate PDS metrics in [Prometheus text format](https://prometheus.io/docs/instrumenting/exposition_formats/). Collection is off by default. The built-in exporter needs no public Grafana service, collector daemon or external telemetry credentials.

## Enable a scrape

1. Add `PDS_METRICS_SECRET` to the deployment's `secrets` list. Provision it as a separate random Worker secret of at least 32 characters. Use a different value from every admin, signing and maintenance credential. Missing or shorter values leave the exporter disabled.
2. Keep the `Metrics` SQLite Durable Object export in `cloudflare.config.ts`. The Worker uses its same-script namespace. Production HTTP routes must include `/_pdsflare/metrics`.
3. Put the same secret in a private file readable by Prometheus and configure an HTTPS [scrape job](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#scrape_config). Replace the example hostname.

```yaml
scrape_configs:
  - job_name: pdsflare
    scheme: https
    metrics_path: /_pdsflare/metrics
    scrape_interval: 15s
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/secrets/pdsflare
    static_configs:
      - targets: ['pds.example.com']
```

The endpoint accepts only GET and checks the Authorization header. It returns 404 when disabled, 401 for missing or invalid credentials, 405 for an authenticated wrong method and 503 if the counters cannot be read. Maintenance mode takes precedence. Responses carry `Cache-Control: private, no-store`. Scrapes do not increment HTTP counters.

## What is recorded

The build retains the pinned upstream event instrumentation and replaces the meter with a Worker adapter. Event logs containing identities are omitted. Only bounded attributes from the event schema enter counters. The route inventory in `docs/routes.json` supplies recognized XRPC method names. Unknown methods share `/xrpc/:method`. Other dynamic paths collapse to fixed categories. Query strings, raw unknown paths, account IDs, client IDs, IPs, mail, tokens, headers and record content are excluded.

| Series | Meaning |
| --- | --- |
| `account_created_total` | New accounts by source and deactivation status |
| `account_deletion_completed_total` | Hidden stores whose data and R2 cleanup finished |
| `account_deletion_stuck_total` | Sweep attempts blocked by a surviving directory account. Retry the deletion request. |
| `account_deletion_failure_total` | Physical removal failures. Check the directory, R2 permissions and later retries. |
| `actor_store_unreadable_total` | Attempts to open stores with missing actor schema. Investigate before recovery or deletion. |
| `session_created_total` | New sessions by source |
| `oauth_authorization_total` | Granted authorizations by first-party flag |
| `http_server_request_duration_seconds` | Histogram by `http_route` and `http_response_status_code`, measured through response headers |
| `pdsflare_database_bytes` | Current SQLite bytes for each shared database by role |
| `pdsflare_delivery_retries_total` | Failed actor delivery attempts rescheduled for a later alarm |
| `repo_ops_written_total` | Committed operations by global or space repository |
| `subscribe_repos_subscribers` | Current WebSockets, read from the sequencer at scrape time |
| `subscribe_repos_events_total`, `subscribe_repos_ops_total` | Events by type and operations delivered across subscribers, including replay |
| `space_repo_syncs_total`, `space_repo_ops_synced_total` | Sync starts and operations by method |
| `appview_request_limit_wait_milliseconds`, `appview_request_limit_rejected_total` | AppView queue latency and rejected requests |
| `spaces_migration_*_total` | Store migration, key publication, unpublishable reasons, failures, PLC backoff and stats drift |

Histograms expose cumulative `_bucket`, `_count` and `_sum` samples. The `+Inf` bucket equals the count. Most series appear after their first event. HTTP duration ends at the response or WebSocket upgrade and excludes streaming to the last byte. Cloudflare clocks can report zero for very short work.

The [upstream PDS Overview dashboard](https://github.com/bluesky-social/pds/blob/main/monitoring/dashboards/pds-overview.json) uses the same PDS business counters and HTTP histogram names. Connect it to your Prometheus data source. Use [Worker analytics](https://developers.cloudflare.com/workers/observability/metrics-and-analytics/) for CPU, wall time, startup and request completion. The upstream Linux node-exporter, Node event loop and V8 host panels have no corresponding Worker host process. This adapter offers authenticated pulls and does not push OTLP or export identifying event logs.

## Operational limits

HTTP observations and related business events are batched into a background RPC to one SQLite object. Histograms update one disjoint bucket per observation and compute cumulative buckets at scrape time. WebSocket counters are updated once per send batch in sequencer storage. Metrics survive isolate restarts. They are operational state outside the native account backup and can reset when the Worker namespaces are replaced.

Enabling metrics adds Durable Object operations and storage writes. Collection is best effort and may drop samples during failures or overload. Do not use the exporter as a billing or audit ledger. Protect the scrape credential as you would access to aggregate service activity.

Run `npm run build` and `node --test test/metrics.test.mjs` to check access controls, counter names, data minimization, bucket ordering, restart behavior and live plus replay WebSocket totals.

## Capacity and delivery alerts

Use [the Worker dashboard](pdsflare-dashboard.json) with your Prometheus data source. Plan headroom for SQL indexes, migration and recovery. The [storage ceiling](https://developers.cloudflare.com/durable-objects/platform/limits/) applies to each actor and each shared object independently. A scrape reads the three shared databases. It never enumerates individual accounts. Monitor large actors separately with Cloudflare's storage analytics.

An example early warning expression is `pdsflare_database_bytes > 8000000000`. Choose an earlier alert if growth is fast. Watch `increase(pdsflare_delivery_retries_total[15m])` alongside errors, the latest relay cursor and delivery of a known write. A healthy directory alone cannot prove the sequencer has caught up.

For a stuck sequencer, stop accepting new writes at the edge while keeping the serving deployment and alarm processing active. Inspect Cloudflare errors, storage usage and quotas. Resolve the cause and wait for delivery before exporting a backup. A blocked actor can have a signed commit in storage waiting for its sequence number. The backup command refuses to omit outstanding deliveries. Never discard pending rows, trim sequence history or switch namespaces to make a failed backup look successful. If growth is approaching the hard limit, take a verified backup and plan a move while there is still space to drain queued writes.

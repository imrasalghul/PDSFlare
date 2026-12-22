# PDSFlare

Run your own [Bluesky Personal Data Server](https://github.com/bluesky-social/pds) on Cloudflare Workers.

PDSFlare runs [`@atproto/pds` 0.7.3](https://github.com/bluesky-social/atproto/tree/348394af9110f42261299c8d15267286eaa716ee/packages/pds) directly in a Worker. It serves the account dashboard and OAuth sign-in, signs repository commits and publishes updates to relays. You can run it without a VPS or a Docker container.

| Cloudflare service | What it handles |
| --- | --- |
| Workers | XRPC requests, account pages, OAuth and federation |
| SQLite-backed Durable Objects | Accounts, repositories, rate limits, background jobs and WebSocket subscriptions |
| R2 | Private storage for images, videos and other blobs |
| Email Service | Account verification, sign-in codes and recovery through the native email binding |

## Try it locally

Use Node.js 24.22.1 or later and npm 11.19.1 on macOS or Linux. No Cloudflare account is required.

```sh
npm ci
npm run dev
```

Open [localhost:8787/account](http://localhost:8787/account), choose **Create a new account** and use the invite code printed on first launch. The local server keeps data across restarts and simulates identity registration and email. See the [local guide](docs/development.md) for additional invites and verification codes.

## Run it on Cloudflare

- **Starting fresh?** [Deploy a new PDS](docs/deployment.md) with your domain, a private R2 bucket and a verified email sender.
- **Already hosting a PDS?** [Migrate your existing server](docs/MIGRATION.md) to preserve your hostname, identities, signing keys, repositories and media. Start with a verified backup and keep the original server available for rollback.

**Check your upload limit before migrating.** A Free or Pro zone limits a single request to [100 MB](https://developers.cloudflare.com/workers/platform/limits/#request-and-response-limits), even on Workers Paid. The native installer allows 300 MiB. PDSFlare can transfer existing blobs in parts during migration. New uploads must fit the zone limit.

## Operator guides

[Configuration](docs/configuration.md) · [Administration](docs/admin.md) · [Backups and rollback](docs/MIGRATION.md#6-backup-rollback-and-upgrades) · [Monitoring](docs/monitoring.md) · [Upstream compatibility and tests](docs/PARITY.md)

## License

PDSFlare is licensed under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE). Copyright © 2027 Helio AG Ventures LLC.

PDSFlare is an independent project based on Bluesky’s open-source PDS and AT Protocol implementations. See [third-party notices](NOTICE.md) for the licenses that apply to upstream code and dependencies.

# Deploy a new PDS

Use this guide to start an empty service. If you already host accounts, follow the [migration guide](MIGRATION.md). Generating a new set of keys for an existing installation can make stored data inaccessible.

## Prepare the domain and account

- Use a Workers Paid account with R2 enabled. Choose a unique Worker name and an empty private bucket. The deployment creates SQLite-backed Durable Object namespaces and a scheduled trigger.
- Set up [proxied DNS and TLS for the Worker routes](https://developers.cloudflare.com/workers/configuration/routing/routes/). Cover the PDS hostname and each handle domain. Check wildcard certificate coverage for nested subdomains. Review overlapping routes before enabling them.
- Enable [Cloudflare Email Service](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/) for your sending domain. The Worker sends account and moderation mail through the `EMAIL` binding.
- Check [platform limits](PARITY.md#differences-that-matter-for-operation) before choosing an upload cap. Account for storage, request, email and scheduled job costs.

Use Node.js 24.22.1 or later, npm 11.19.1 and Git on macOS or Linux. The build runs upstream migrations against a local SQLite database. You may need a compiler toolchain if your platform has no prebuilt SQLite module.

## Create the deployment profile

Replace all example domains, addresses and resource names below. From the repository root, install the dependencies and check the Cloudflare account selected by the project CLI.

```sh
npm ci
npx cf auth login
npx cf auth whoami
npm run configure -- fresh --hostname pds.example.com \
  --worker example-pds --bucket example-pds-blobs \
  --email 'Example PDS <accounts@example.com>' \
  --moderation-email 'Example PDS <moderation@example.com>'
```

Review the generated routes, public settings and resource names in `.deployment.json`. Store an encrypted backup of both that file and `.secrets.json` away from the checkout. Keep the signing, session and encryption credentials stable. The [configuration reference](configuration.md) covers custom routes and service endpoints. Leave the dedicated Chat settings empty for standard Bluesky routing.

```sh
npm run build
npx cf deploy --prebuilt --secrets-file .secrets.json --dry-run
```

The dry run checks packaging. Review the Worker name, bindings and routes in the output. If you change the profile, rebuild and run the check again.

## Deploy and verify

The following commands create billable resources and activate the routes. Skip bucket creation if you already created the dedicated private bucket.

```sh
npx cf r2 buckets create --name example-pds-blobs
npx cf deploy --prebuilt --secrets-file .secrets.json
export PDS_ORIGIN=https://pds.example.com
curl --fail --silent --show-error "$PDS_ORIGIN/xrpc/_health"
npm run admin -- create-invites --secrets .secrets.json
```

The health endpoint should return HTTP 200. The default version string for this release is `0.4.7003`. The admin CLI prints the location of the private file containing your first invite code. Open `https://pds.example.com/account`, create your account and verify the email address.

After signup, [check your identity and relay status](MIGRATION.md#5-activate-the-worker), confirm that sign-in works from a second browser and test an upload. Keep registration invite-only. Review [storage](storage.md), [monitoring](monitoring.md) and [backup procedures](MIGRATION.md#6-backup-rollback-and-upgrades) before adding more accounts.

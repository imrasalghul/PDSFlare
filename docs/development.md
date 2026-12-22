# Local PDS development

Use Node.js 24.22.1 or newer on macOS or Linux. From the repository root, run the following commands.

```sh
npm ci
npm run dev
```

The command builds the Worker and runs it in Miniflare on `127.0.0.1:8787`. You can use it without a Cloudflare account or a deployment configuration. On the first start, copy the one-use invite printed in the terminal.

1. Open [the account page](http://localhost:8787/account) and choose **Create a new account**. Use `localhost` in the browser for the PDS issuer and cookies.
2. Choose a username such as `alice`. Enter the invite, a synthetic address such as `alice@example.com` and a password used only for local testing. The full handle is `alice.test`.
3. Open **Account**, choose **Verify**, then **Send verification code**. In a second terminal, run `node scripts/dev.mjs mail`. It prints the latest simulated email subject and the path to the complete MIME message. Enter the code in the browser.
4. Stop the server with Ctrl+C. Start it again on the same port to sign back in. Rebuild after source changes with `npm run dev`.

## Local commands

| Command | Result |
| --- | --- |
| `npm run dev` | Build and start the default local server |
| `node scripts/dev.mjs` | Start an already built Worker |
| `node scripts/dev.mjs invite` | Issue another single-use invite on the running server |
| `node scripts/dev.mjs mail` | Read the latest local email while the server is running |
| `curl http://127.0.0.1:8787/xrpc/_health` | Read the PDS health response |

Each port has an independent profile. For example, start a fresh one with `npm run dev -- --port 8789`, open `http://localhost:8789/account` and use `node scripts/dev.mjs invite --port 8789` or `node scripts/dev.mjs mail --port 8789`. The listener is fixed to IPv4 loopback. A private Unix socket passes invite requests to the running process. The command never prints the admin password.

## Isolation and storage

The local Worker has a private PLC directory that validates each signed operation and stores its ordered history. Its outbound fetch handler rejects all other destinations. No public handle registration, relay, AppView or remote OAuth client metadata is available. Use test data only. Local identities cannot be resolved on the public network.

Both classes of transactional mail use the official `EMAIL` binding in [local simulation mode](https://developers.cloudflare.com/email-service/observability/local-development/sending/). The local launcher supplies its own bindings and keys. It does not load deployment secrets, SMTP URLs or remote mail credentials. Miniflare removes session mail on shutdown.

The ignored directory `.pdsflare/dev/8787/` contains `keys.json`, `plc.sqlite`, Miniflare SQLite and R2 storage under `state/`, and temporary mail under `tmp/`. The process uses owner-only permissions. Keep keys and state together. A missing key file on an existing profile stops startup. To keep an experiment separate, use a different port. If you discard a profile, stop its server first and remove only that port's directory. Other `.pdsflare/` subdirectories may contain production backups.

## Checks

After a build, run `node --test test/dev.test.mjs`. The tests create a disposable profile, exercise invite issuance and email confirmation, restart the Worker, read a persisted blob, update the handle and check the PLC history and file permissions.

With Google Chrome installed, run `npm run test:browser` after building. Playwright Core is pinned as a development dependency. Both tests use new profiles and block off-site browser requests. The first drives signup, restarts the Worker, signs in with a fresh browser context, verifies email and removes the disposable profile. The second drives the same authorization page on the native PDS and workerd. It signs into the selected account, approves a loopback client, intercepts the callback locally, checks the returned state and exchanges the authorization code for a DPoP-bound token for the correct DID. The test compares the scope and token type from the two servers.

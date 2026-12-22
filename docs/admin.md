# Live PDS administration

The local CLI calls standard PDS XRPC endpoints. Run it from the repository root against a PDS in normal service. No deployment, maintenance mode or direct database access is needed. The separate [maintenance commands](ops.md) handle recovery, reindexing and key rotation.

## Connect

Set `PDS_ORIGIN` to the exact PDS origin, including the scheme. Use HTTPS. The CLI permits HTTP only for loopback development. Embedded credentials, path prefixes, query strings, fragments and redirects are refused.

Supply `PDS_ADMIN_PASSWORD` through a secret manager in the process environment, or explicitly pass `--secrets FILE` to read that field from a local JSON file. An explicit file takes precedence. It must be an owner-only regular file such as the generated `.secrets.json` with mode 0600. Symlinks and files with additional hard links are refused. The CLI never automatically opens a deployment's secrets.

```sh
export PDS_ORIGIN=https://pds.example.com
npm run admin -- account list --secrets .secrets.json
```

For a [local development server](development.md) on the default port, use its test keys.

```sh
export PDS_ORIGIN=http://localhost:8787
npm run admin -- account list --secrets .pdsflare/dev/8787/keys.json
```

Verify the destination before each operation. A PDS admin password grants broad access. The CLI sends HTTP Basic credentials only to admin-protected XRPC calls on that origin. Keep passwords out of command arguments and shell history. Account listings include email addresses and should remain private.

## Commands

The following arguments go after `npm run admin --`. Add `--secrets FILE` if you use file-based credentials. Use `npm run --silent admin --` to suppress npm's banner when consuming JSON programmatically.

| Arguments | Effect |
| --- | --- |
| `account list` | Follow every repository page and combine the results with admin account details. Print handles, emails, DIDs and account status. |
| `account create --handle HANDLE --email EMAIL` | Issue a one-use invite and create the account using the standard signup endpoint. Save a generated password in a private file. |
| `account reset-password DID --yes` | Replace the password and save the generated password in a private file. The PDS revokes refresh tokens. |
| `account takedown DID --yes` | Apply an account takedown. |
| `account takedown DID --reverse --yes` | Remove the account takedown. This may make the repository public again. |
| `account delete DID --yes` | Permanently delete the local account and its actor store. Back up first. Remote copies can persist. |
| `create-invites --count 3 --use-count 1` | Issue three separate one-use codes. Both numbers default to one. |
| `request-crawl relay.example.com,relay2.example.com` | Ask each relay to crawl the PDS hostname. Bare relay names use HTTPS. With no argument, use the comma-separated `PDS_CRAWLERS` environment value. |

Account changes by DID check that the account exists before sending the mutation. Double-check the DID before supplying `--yes`. The compatibility forms `account create EMAIL HANDLE`, `account untakedown DID --yes`, `account reverse DID --yes` and `create-invite-code` also work.

Requesting a crawl contacts external services. The relay receives only the hostname from `PDS_ORIGIN`, without account data or admin authorization. Relay calls do not load the secrets file. Acceptance only means the relay accepted the request.

## Passwords and invite codes

The CLI writes generated passwords and invitation codes only to new files with mode 0600. By default it chooses a unique path in the ignored, private `.pdsflare/admin/` directory. To select a specific new file, pass `--out FILE` and use a secure directory outside version control. Existing files are never replaced. A successful command prints a JSON summary containing `passwordFile` or `inviteFile`. Each line of the private file is a JSON object with a `password` and account identifier, or a `code` and `useCount`. Transfer those values securely and retire the local copy when appropriate.

For account creation or a password reset, `--password-stdin` accepts one UTF-8 line from a pipe or redirected file and skips creating a password file. Interactive terminal input is refused to prevent echoing the password. For example, with the admin password already provided through the environment, run the following.

```sh
node scripts/admin.mjs account create --handle alice.example.com --email alice@example.com \
  --password-stdin < /private/path/new-password
```

Generated passwords are saved before the remote change. Invitation codes are saved in completed batches of up to 16. A file can remain after a failed or interrupted command. Verify the account or invite history before retrying any mutation. If signup fails, the CLI attempts to disable the one-use invitation it generated for that attempt. The CLI never automatically retries a mutation.

## Compatibility and checks

The [upstream pdsadmin notice](https://github.com/bluesky-social/pds/blob/main/pdsadmin/help.sh) recommends `goat`. Operators already using it can keep using `goat pds admin` and `goat relay host request-crawl` with the same HTTP interfaces. Consult `goat pds admin --help` for the installed version's flags.

After building the Worker, run `node --test test/admin.test.mjs`. Tests use disposable accounts, private local PLC state and loopback relay fixtures. They check the complete account lifecycle, pagination, protected credential files, invite batches and refusal to follow redirects.

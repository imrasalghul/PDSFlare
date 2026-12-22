# Running pinned PDS tests with workerd

Run `npm ci`, `npm run build` and `npm run audit` before `npm run test:upstream`. The audit fetches missing reference sources and verifies the upstream pins. Vitest runs the suites selected in [config.mjs](config.mjs). To exercise the seven enabled Spaces suites alone, run `npm run test:upstream -- space/`.

The [test bodies and assertions](https://github.com/bluesky-social/atproto/tree/348394af9110f42261299c8d15267286eaa716ee/packages/pds/tests) stay intact. The health-check failure case in `server.test.ts` carries an upstream `it.skip`. See [the test inventory](../../docs/upstream-tests.md) for files run by each project.

## Proxy network suites

After the build and audit above, run the following from the repository root as a non-root user.

```sh
npm ci --prefix test/network --ignore-scripts --no-audit
npm run test:network
```

The separate [network project](../network/config.mjs) runs all 12 files in the pinned PDS `tests/proxied` directory. For a focused run use `npm run test:network -- proxy-catchall decompression-bound`. Keep the platform's optional PostgreSQL binary package installed. The dependency tree under `test/network` is used only for these tests.

- [PostgreSQL setup](../network/postgres.mjs) creates a fresh temporary cluster, reserves a free loopback port, disables Unix sockets and generates a per-run password. Each AppView network gets its own schemas. Teardown stops the cluster and removes its directory. The test process ignores developer database, Redis and Rolodex settings. The pinned dev-env requires a Redis setting at startup, but its AppView does not use a Redis server in these suites.
- [The test launcher](../network/dev-env.mjs) replaces dev-env's `TestPds.create` with the built Worker. The real dev-env PLC, AppView, Bsync, Ozone, feed generator, SDKs and test data remain in use wherever the suite starts them. [The loopback guard](../network/loopback.mjs) confines the Node servers and TCP clients to loopback. [The relay](../network/relay.mjs) streams HTTP between workerd and those services without automatic decoding and preserves socket failures. A forced DID refresh in the fixture evicts the matching Worker SQL cache row.
- The OAuth audience suite mounts only the catch-all on an Express server. [Its adapter](../network/oauth-handler.ts) converts the verifier stub's identity and scopes into a signed DPoP request to the Worker. That fixture leaves the AppView URL unset so its dedicated `getFeed` handler cannot intercept the catch-all request. The Worker still performs the actual audience check and service dispatch.
- The limiter metrics suite installs spies in Node. [The test-only Metrics subclass](../network/metrics.mjs) sends the AppView samples recorded by the Worker's actual metrics object to those spies. It consumes the short fixture reply and waits for recording to complete before the test inspects the calls.
- The [separate wire test](../federation-proxy.test.mjs) uses direct HTTP clients and compares native and Worker responses byte for byte for gzip, deflate and Brotli. It exercises the limit on compressed wire bytes and the separate limit on decoded errors and read-after-write bodies. This comparison runs in the regular Node suite without the network project's dependencies.

## Fixture adaptations

- [fixtures.ts](fixtures.ts) serves the built Worker on ephemeral loopback sockets. Each PDS gets its own workerd instance with disposable Durable Object and R2 storage. Node-side test setup and inspection access the same storage through Miniflare. The network supplies a local PLC directory and routes mock client metadata, JWKS documents and inter-PDS traffic to local services.
- [config.mjs](config.mjs) redirects fixture imports and generated code to their pinned equivalents. It changes the mock client origin in `_space.ts` to a test HTTPS hostname and exposes the dev-env lexicon seed documents during Vitest transforms. This lets the test client publish signed attestations and lets the native provider resolve the example space type without contacting a public directory.
- The upstream `SpaceClient.asOAuth` helper spies on an in-process verifier. The test transform replaces that helper's spy with [oauth.ts](oauth.ts). The requested grant and user identity are fixture inputs. A Node instance of the pinned OAuth provider materializes the scope and issues a stateful access token into the destination's real account store. The client signs a fresh ES256 DPoP proof for each request. The Worker checks the token, proof, nonce, account and permissions through the normal handlers. Browser login and consent are covered separately in [auth-oauth.test.mjs](../auth-oauth.test.mjs).
- The `oauth-lexicon` suite publishes its permission set through the Worker, then sets the authority DID on the Node fixture. The provider's `LexResolver` reads that authority's actual record from the actor store. External lexicon lookups fail the test. The assertions here exercise the Node provider's permission manager.
- [mail-binding.mjs](mail-binding.mjs) sends the Worker's rendered MIME messages to a local Miniflare handler. [mail.ts](mail.ts) makes the recipient, subject, HTML and code observable to upstream mailer spies. It infers the mailer method from the subject and looks up the handle for sign-in and password reset by recipient. The spies therefore cannot verify the original in-isolate method arguments. Direct account manager calls use the pinned Node implementation with the same directory data and a JSON mail transport. [accounts.test.mjs](../accounts.test.mjs) separately exercises the Miniflare Email binding.
- [wait-until.mjs](wait-until.mjs) is a Miniflare-only entrypoint that imports the unchanged bundle. The fixture's `backgroundQueue.processAll()` waits for request `waitUntil` work and for first-attempt syncer notices to leave the directory queue. Its test-only `Jobs` subclass observes the real alarm until registration cleanup finishes. The retry fixture waits for the rows the upstream tests explicitly mark due. A failed alarm, directory error or 15-second notification timeout fails the test. The production entrypoint has no drain handler.
- The registration deletion race spies on a native signing-key lookup between authorization and registration. While the Worker waits for the outgoing confirmation, the fixture runs that spy and lets its delete request finish. The test still checks the Worker's rejection and verifies that no stale registration survives recreation.

These checks use local services and synthetic credentials. They exercise neither live Cloudflare limits nor the delivery or availability of public relays.

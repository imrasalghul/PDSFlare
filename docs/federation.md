# Federation and outbound services

The build keeps the [pinned PDS 0.7.3 handlers](https://github.com/bluesky-social/atproto/tree/348394af9110f42261299c8d15267286eaa716ee/packages/pds/src) for DID and handle resolution, proxy authorization, service selection, signed service JWTs, response filtering, upstream error parsing and read-after-write. `scripts/federation-plugin.mjs` changes the network transports and coordinates limits across isolates. It stops the build if the relevant upstream code has changed.

## DNS and HTTP

Keep `global_fetch_strictly_public` enabled to route same-zone requests through Cloudflare's public front door. The production compatibility date supports the redirect error mode used by upstream identity, lexicon and OAuth clients. The earlier Miniflare compatibility date enables `fetch_redirect_error` explicitly. See [Workers fetch](https://developers.cloudflare.com/workers/runtime-apis/fetch/) and [compatibility flags](https://developers.cloudflare.com/workers/configuration/compatibility-flags/).

- Keep `PDS_DEV_MODE` and `PDS_DISABLE_SSRF_PROTECTION` off in production. The upstream safe fetch policy requires HTTPS, checks hosts and ports, caps response sizes and requires an explicit redirect mode. The Worker checks every redirect target, drops credentials on origin changes and refuses to replay streamed bodies. Proxy requests carrying a service JWT never follow redirects.
- The primary handle lookup uses [Workers DNS](https://developers.cloudflare.com/workers/runtime-apis/nodejs/dns/) for TXT records and the upstream HTTPS well-known fallback. Both the default resolver and `PDS_USE_SYSTEM_DNS_LOOKUP` use Worker DNS. There is no operator-controlled hosts file. `PDS_HANDLE_BACKUP_NAMESERVERS` can name public backup resolvers accepting TCP DNS on port 53. The default Cloudflare resolver addresses use native DNS because Workers block sockets to Cloudflare IPs.
- For protected HTTP destinations, the PDS checks literal IPs and all addresses returned by the DNS preflight. Fetch owns the final DNS lookup and connection. Deployed Cloudflare Workers enforce their own private-network restrictions at connection time. Use public DNS names for upstreams because Cloudflare also blocks most direct IP-literal fetches. Local Miniflare cannot certify the deployed edge policy.
- `PDS_DID_PLC_URL`, the AppView URL and DID, moderation URL and DID, report URL and DID, and `PDS_CRAWLERS` follow the upstream environment schema. Treat these as trusted operator configuration. The configured AppView and [optional Chat endpoint](configuration.md#optional-chat-service) use trusted transports. A service selected through a DID document receives the protected transport.
- `PDS_PROXY_HEADERS_TIMEOUT`, `PDS_PROXY_BODY_TIMEOUT`, `PDS_PROXY_MAX_RESPONSE_SIZE`, `PDS_FETCH_MAX_RESPONSE_SIZE` and `PDS_PROXY_MAX_RETRIES` apply to their respective transports. Only GET and HEAD network failures are retried. Each AppView attempt counts against the configured AppView limit. A separate Chat endpoint uses its own transport. Workers negotiates the HTTP version, so `PDS_PROXY_ALLOW_HTTP2` cannot force the upstream protocol.

## Proxy compression and limits

The catch-all forwards the client's `Accept-Encoding`. Handlers that may need to read the result use the pinned [pipethrough negotiation](https://github.com/bluesky-social/atproto/blob/348394af9110f42261299c8d15267286eaa716ee/packages/pds/src/pipethrough.ts) and `PDS_PROXY_PREFER_COMPRESSED`. The entrypoint restores the client's header from `request.cf.clientAcceptEncoding` when available. [Cloudflare compression rules](https://developers.cloudflare.com/workers/runtime-apis/fetch/#how-the-accept-encoding-header-is-handled) can still affect what the origin or end client sees.

The proxy sets `encodeResponseBody: 'manual'` on Worker fetch. It counts the incoming encoded bytes against `PDS_PROXY_MAX_RESPONSE_SIZE` while streaming. A compressed success within the wire cap can pass through unchanged even if decoding it would produce a larger body.

One transport difference concerns a successful catch-all reply with a declared length above the cap. The Worker returns 502 before committing headers. Native undici closes the connection when the first excessive chunk arrives, which can terminate a response after the client has seen a 200. Cloudflare owns the client socket. If the size is unknown and the limit is exceeded after streaming begins, the Worker fails the stream.

When the PDS needs to parse an error or merge local writes into an AppView reply, the upstream decoder enforces the same cap independently on the expanded bytes. An oversized decoded read-after-write body produces a 502 with `upstream response too large`. An oversized wire body fails at the transport first. Error parsing discards an oversized upstream error document and preserves the native status mapping. The decoded response path drops the old wire length and encoding before Express negotiates the new reply.

## Shared state

Keep the SQLite-backed `Federation` Durable Object export in `cloudflare.config.ts`. The Worker uses its same-script namespace. Direct AppView client calls and proxied requests share one sliding one-second rate window and concurrency cap. The four upstream controls are `PDS_BSKY_APP_VIEW_MAX_REQUESTS_PER_SECOND`, `PDS_BSKY_APP_VIEW_MAX_CONCURRENT_REQUESTS`, `PDS_BSKY_APP_VIEW_MAX_QUEUED_REQUESTS` and `PDS_BSKY_APP_VIEW_MAX_QUEUE_MS`. A full or expired queue returns the upstream 429 with a jittered Retry-After.

The object persists recent grants and concurrency leases. Slots are released at response headers, or immediately for a streamed upload. An abandoned slot expires after the larger of 60 seconds and the configured header timeout plus 10 seconds. Waiting callers are live RPCs and must reconnect on a process restart. A separate object per PDS hostname persists the upstream 20-minute crawler cooldown. Notifications remain best-effort and are triggered by repository updates.

## Mail

Use the native [Cloudflare Email Service binding](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/) named `EMAIL` for production. Enable Email Sending on the sender domain, set `PDS_EMAIL_FROM_ADDRESS` and optionally `PDS_MODERATION_EMAIL_ADDRESS`, and leave both SMTP URLs unset. The Worker hands each multipart message to `env.EMAIL.send(new EmailMessage(...))`. There is no HTTP mail transport or API token.

The included `cloudflare.config.ts` uses `bindings.sendEmail` with `allowedSenderAddresses` derived from the configured account and moderation senders. The build extracts bare envelope addresses from display names and removes duplicates. With neither sender configured the binding has no sender restriction. An installation serving public accounts must be able to reach its users' destinations. With no sender or SMTP URL set for a class of mail, upstream retains its JSON dry run for that class. A sender without a binding or SMTP URL fails startup. Retain `PDS_EMAIL_DISABLE_CONFIRMATION_LINK` if already set.

The import command omits existing SMTP URL secrets by default and preserves the sender addresses. To opt into an existing external submission server, pass `--keep-smtp` during configuration. An explicit `PDS_EMAIL_SMTP_URL` or `PDS_MODERATION_EMAIL_SMTP_URL` secret selects SMTP for that sender. Delivery errors never trigger an automatic change of transport.

Use a public SMTP submission hostname with implicit TLS on 465 or STARTTLS on 587 with `?requireTLS=true`. Percent-encode user names and passwords in the URL. Workers [TCP socket restrictions](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/) apply, including default blocking of port 25, private networks and Cloudflare IP ranges. Nodemailer still renders the original multipart templates and performs SMTP authentication. The adapter delegates DNS to the socket and disables pooling across Worker requests. Validate TLS and sender authorization with the operator's relay in staging.

## PLC rotation through AWS KMS

Choose one of the upstream key providers. For an existing KMS-backed PDS, retain its original `PDS_PLC_ROTATION_KEY_KMS_KEY_ID` and omit `PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX`. Configure Worker secrets `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and, for temporary credentials, `AWS_SESSION_TOKEN`. Rotate temporary credentials before expiry. The adapter signs requests with aws4fetch against the regional AWS KMS HTTPS endpoint. It does not load a host's shared credentials file or instance metadata.

The upstream keypair uses an ECC_SECG_P256K1 signing key. Scope permissions to [GetPublicKey](https://docs.aws.amazon.com/kms/latest/APIReference/API_GetPublicKey.html) and [Sign](https://docs.aws.amazon.com/kms/latest/APIReference/API_Sign.html) on that key. The private key remains in KMS. Confirm the existing rotation DID before switching traffic. Never create a replacement key as part of migration.

## Local verification

Run `npm run build` followed by `node --test --test-concurrency=1 test/federation*.test.mjs`. Tests use disposable PLC, DNS, AppView, relay and AWS responses, a [local send_email simulator](https://developers.cloudflare.com/email-service/observability/local-development/sending/) and a loopback SMTP sink. They exercise the assembled Worker, validate service signatures and PLC genesis, verify read-after-write and shared rate limits, check native sender restrictions and confirm an account using the actual generated mail. The fixtures do not contact live services or verify production sender onboarding, IAM, external DNS availability, TLS trust or public relay delivery. Leave remote email bindings off during local testing.

[The wire comparison](../test/federation-proxy.test.mjs) starts a native PDS and the Worker with the same response cap. It compares compressed HTTP bytes, forwarded headers, parser failures and errors for gzip, deflate and Brotli. For the 12 pinned proxy suites with a local PLC, AppView, Bsync and Ozone, follow the [network test instructions](../test/upstream/README.md#proxy-network-suites).

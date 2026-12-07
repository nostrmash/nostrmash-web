# Relay Manager

Open **Network → Relay Manager**, enter an npub, or open **Inspect relay configuration** from a profile. Anyone can inspect an account and preview changes. To apply a change, connect a browser signer through NIP-07 or paste a `bunker://` link from a NIP-46 signer. The signer must control the inspected account. Remote signer sessions live in memory and disconnect when you leave the manager or choose **Disconnect signer**.

## Check and review

The workspace starts a read-only check as soon as an account opens. It compares NostrMash’s index, receipts saved in this browser, and signed lists from up to six relay hosts. The overview describes Posts, Messages, and optional Search. It shows when the check ran and identifies uncertain lists. **Technical details** shows which events the index, browser receipts, and signed sample identified.

**Review message relays**, **Review post relays**, or **Review search relays** opens the exact review when there is one suggestion. With several suggestions, include or skip each one and return to earlier choices as needed. Including a change saves it for review. Suggested addresses still depend on the relay’s behavior and the Nostr apps involved.

Use **Current relays** for addresses, **Edit relays** for an exact draft, and **Other lists** for Favorites, Marmot, Wiki, or custom optimization settings. Specialist lists start unselected. The optimizer may suggest changes to an explicitly selected existing Favorites list. New favorites remain a personal choice. Encrypted relay sets and private storage may require the Nostr client that created them.

A legacy public configuration can be upgraded without changing the existing follows event. An explicitly empty modern list takes precedence over legacy declarations. If the index is unavailable, you can still inspect the signed sample and edit a draft. Validation and publication require the relay service. If a signed source is incomplete and requires authentication, an owner can grant scoped relay authentication from the draft review’s Technical details and run a source check before reviewing the signable change.

## Sign and publish

- The final review shows the exact relay additions and removals, confirms how many signatures are required, and gives access to the complete event contents and publication destinations. Public inbox and outbox share a kind 10002 event. Each changed Messages or Search list has its own signature.
- Before signing, the browser checks current signed sources, the account blocklist and signed deletions, then asks the backend to validate the exact scope. The browser reads up to four configuration versions per kind and samples kind 5 deletion events. Two distinct hosts must complete both rounds. Signed evidence received before timeout can still inform the check. Filters that exceed the record limit cannot establish a complete sample.
- The newest independently available surviving event wins under NIP-01 ordering. An event-ID deletion covers its specific target. A coordinate deletion covers every matching version through its timestamp. A surviving older version is a replacement source only when the index and signed evidence establish its precedence. An unavailable indexed or previously published winner and an unresolved blocklist prevent signing.
- A materially changed proposal needs a fresh review. Creation and restoration require the scoped application contract and explicit owner authorization. Restoration requires signed deletion evidence and a timestamp above its floor.
- The browser verifies the signer’s returned event and checks for source and blocklist changes again before the first network send. Publication and retry independently compare the list’s members and destinations with the current blocklist. Changed authority withdraws retry authorization and preserves previous acknowledgements.
- Relay acceptance, exact event retrieval, sampled latest-version agreement, and the NostrMash index update are reported separately for each list. **Retry pending relays** sends the same event to unaccepted destinations after a fresh safety check. An additional eligible destination can be chosen explicitly in Technical details. Earlier relay authentication consent does not extend to an added destination.
- **History** holds browser receipts and, when available, the previous membership snapshot. Rechecking an event only reads relays. Restoring a previous Posts, Messages, or Search list opens an exact draft for a fresh review and signature.

The frontend uses the backend `relay-config-v1` contract. The verified source and blocklist extensions in this release candidate are pinned in `e2e/relay-manager-backend-ref.txt`. Older services still use the conservative replacement path. [Backend contract PR](https://github.com/nostrmash/nostrmash/pull/34)

## Production POST checks

The same-origin handler accepts a fixed operation allowlist. Optimizer and verifier POSTs are limited to 64 KiB, use no-store and reject redirects in a Workerd-compatible way. Request payloads and signed sources stay out of request tracing and error telemetry. Browser signer operations use direct relay WebSockets.

### Production connection and checks

Cloudflare Bot Fight Mode challenged the production Worker's public API requests. The production Worker now uses the `RELAY_MANAGER_ORIGIN` VPC service for its fixed Relay Manager operations. Browser requests still enter through the public website. Node development and branch previews use their configured public or fixture API. A failed private call returns an error to the caller. [Cloudflare VPC services](https://developers.cloudflare.com/workers-vpc/configuration/vpc-services/)

The origin runs the [connector and gateway](../deploy/relay-manager/compose.yaml) under `/opt/nostrmash-relay-manager`. The connector opens an outbound tunnel. The gateway listens on the connector network and allows the listed methods and paths through to the Coolify project's `edge:8080` service. Docker DNS tracks the edge across releases. The gateway forwards the website's visitor address for API rate limiting. Its access log contains the method, status and elapsed time.

To update the origin, copy `compose.yaml` and `nginx.conf` into that directory and run `docker compose up -d` there. The on-host `.env` supplies `NOSTRMASH_ORIGIN_NETWORK`. The tunnel credential lives in `tunnel.token`, readable by the connector user (UID 65532, mode 0400). Check connector status in Cloudflare and gateway responses with `docker compose logs --tail 20 gateway`. The production binding in `wrangler.jsonc` points to the service on port 8080.

The **Relay Manager production probe** checks account lookup, optimization, exact draft validation and signature verification on the deployed website. The verifier fixture uses an invalid signature so it cannot dial relays. To run the same first-attempt checks locally:

```sh
node scripts/prod-validate.mjs https://nostrmash.com --relay-flow-only
```

The main-branch deployment runs the full site validator with `--require-relay-manager-v2`. Both validators report HTTP 403 immediately with available Ray IDs. Check the outer Ray on the website, any upstream Ray on the public API, and connector health for private service failures.

## Cross-repository release gate

The **Relay Manager integration** workflow checks out the pinned Go commit and runs the isolated PostgreSQL launcher with Playwright. The launcher binds to loopback, seeds disposable accounts, starts the registered Go HTTP routes and destroys the fixture database when the test command exits. The browser uses its mock NIP-07 signer and controlled WebSocket relays. Only the verifier request’s destination URLs are replaced with the loopback replicas, and the request still traverses the actual frontend route and Go verifier.

To reproduce locally, use a pnpm/Node toolchain for the frontend, Git, Bash, curl, Docker, and the Go version from the backend’s `go.mod`. Run from the frontend root with the backend repository checked out beside it.

```sh
pnpm install --frozen-lockfile
pnpm test:e2e:install
backend_revision=$(cat e2e/relay-manager-backend-ref.txt)
git -C ../nostrmash fetch origin "$backend_revision"
git -C ../nostrmash switch --detach "$backend_revision"

RELAY_MANAGER_BACKEND_REVISION="$backend_revision" \
  ../nostrmash/scripts/relay_manager_integration.sh -- bash -c '
    NOSTRMASH_API_BASE_URL="$PLAYWRIGHT_API_BASE_URL" NEXT_PUBLIC_SITE_URL=http://127.0.0.1:3000 pnpm build &&
    pnpm exec playwright test e2e/relay-manager.spec.ts --grep "Go API integration" --workers=1
  '
```

Set `RELAY_MANAGER_ARTIFACTS=1` to capture screenshots and video. The integration job covers legacy migration, first-time creation, explicit empty replacement, exact manual editing, independent application, restoration, displaced source review, the surviving version after an ID deletion, a deleted blocklist and blocked-member retry. The ordinary portable suite covers read-only inspection, authentication and account switching using browser-controlled fixtures.

The mobile browser checks run Android Chromium and iPhone WebKit profiles. The remote-signer test exchanges encrypted NIP-46 messages with a disposable signer and verifies that publication occurs only after review. For a physical-device release check, use a test account and a signer app on each platform. Exercise first-time preview and authorization, signer rejection, a successful replacement and receipt recovery after reloading. Check the same flow with VoiceOver or TalkBack enabled.

The scheduled and post-deploy probes check the public edge with bot protection enabled. A failed application check fails the primary job. A Cloudflare challenge records the check and Ray ID and starts a second job that repeats the affected checks. The default runners are Linux and macOS. Set `PUBLIC_EDGE_CONFIRM_RUNNER` to an independent runner label if needed.

The confirmation job checks the egress networks using Cloudflare trace and RIPEstat routing data. It requires different routed prefixes and either different originating networks or different Cloudflare locations. If an affected check passes independently, the workflow reports a single-network challenge. Exit 2 on confirmation means both networks were challenged on the same check. Exit 3 means independent coverage could not be established and needs monitoring follow-up. Running the probe directly still exits 2 on any challenge.

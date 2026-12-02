# Relay Manager

Open **Network → Relay Manager**, enter an npub, or open **Inspect relay configuration** from a profile. The workspace shows the inspected account and the signer separately. Anyone can inspect a public configuration and preview changes. Applying changes requires a NIP-07 signer for that account.

## Inspect, edit and review

The workspace shows public inbox and outbox, direct messages, search and any public outbox used for Marmot KeyPackage discovery. A missing public declaration can coexist with locally configured relays. An explicitly empty modern list takes precedence over legacy declarations. If the index is incomplete, **Check signed public lists** samples public sources without authenticating. Evidence from a bounded relay sample can reveal an event missing from the index. Other relays may have additional copies.

The primary action depends on the account. A legacy-only account can upgrade from its effective inbox and outbox. The upgrade publishes a new kind 10002 and preserves the existing kind 3 follows event. The manual editor can retain existing endpoints, change memberships, or set a custom publishing relay in the public outbox. A deleted list requires separate restoration review. Favorites, blocked relays, custom sets, encrypted client-only storage and Blossom appear under other lists and evidence.

Balanced is the default strategy. The other strategies favor publication and reach, privacy evidence, fewer connections, operator diversity, or custom constraints. Public roles are selected by default. Optional roles can be selected independently. Review shows additions, removals, retentions and outstanding requirements. Declared overlap measures overlap with observed declarations. Event delivery is outside that measurement.

## Apply and verify

- **Apply configuration** checks signed relay sources, the account blocklist and signed deletions, then asks the backend to validate the exact request scope. Public inbox, outbox and applicable Marmot dependencies share one kind 10002 event. Choosing a subset reruns the backend validation with the same constraints.
- The browser reads up to four configuration versions per kind. It then asks the same bounded relay sample for kind 5 events tagged with the applicable coordinates or the exact candidate, indexed and previously signed event IDs. Two distinct hosts must complete both rounds. Signed positive evidence received before timeout still counts as evidence. Filter mismatches or responses at the record limit cannot establish a complete sample.
- The newest independently available surviving event wins under NIP-01 ordering. An event-ID deletion covers its specific target. A coordinate deletion covers every matching version through its timestamp. A surviving older version is a replacement source only when the index and signed evidence establish its precedence. An unavailable indexed winner or unresolved blocklist prevents publishing.
- Creation and recreation require the scoped application contract and explicit owner authorization after source discovery. Recreation requires matching signed deletion evidence and a timestamp above its floor. A previously deleted blocklist can be used as empty only when the signed deletion and the sample establish that no applicable blocklist survives.
- The browser checks the exact signer response and refreshes source and blocklist evidence again before its first network send. Publication and retry independently compare the list’s members and destinations with the current blocklist. Changed authority withdraws retry authorization and preserves previous acknowledgements.
- Relay acknowledgements, exact event retrieval, sampled latest-version agreement and the NostrMash index each have their own status. The browser checks the exact event when the service sample is incomplete. A known conflict has priority over the indexed copy and acknowledgements. Receipt recovery performs read-back only.
- If publication is partial, the same review can authorize sending the same event to an additional eligible public outbox relay. Each added destination is chosen explicitly and rechecked with the current source, signer and blocklist. The earlier relay authentication consent does not apply to a new destination.
- An optional consent in the target details permits NIP-42 authentication for those reviewed connections when a relay requires it. Authentication rejection has its own receipt outcome.

The frontend uses the backend `relay-config-v1` contract. The verified source and blocklist extensions in this release candidate are pinned in `e2e/relay-manager-backend-ref.txt`. Older services still use the conservative replacement path. [Backend contract PR](https://github.com/nostrmash/nostrmash/pull/34)

## Production POST checks

The same-origin handler accepts a fixed operation allowlist. Optimizer and verifier POSTs are limited to 64 KiB, use no-store and reject redirects in a Workerd-compatible way. Request payloads and signed sources stay out of request tracing and error telemetry. Browser signer operations use direct relay WebSockets.

On December 2, the standalone hosted smoke reproduced a Worker JSON HTTP 403 for the verifier. Its outer Ray was `a63b2bd24d876aeb-DFW`. Cloudflare Security Events recorded a Bot Fight Mode managed challenge on `api.nostrmash.com/api/v1/relays/verify` at 16:55:05 Riga time, Ray `a63b2bae6bd0b65c`. Both same-origin POSTs returned HTTP 200 and no-store in Chromium and from the controlled workstation validator. [Hosted rerun](https://github.com/nostrmash/nostrmash-web/actions/runs/46065906753/job/143556079255) · [Bot Fight Mode limitations](https://developers.cloudflare.com/bots/get-started/bot-fight-mode/#limitations)

For release validation, run the focused check from an operator-approved controlled machine with working egress to the deployed Worker.

```sh
node scripts/prod-validate.mjs https://nostrmash.com --relay-posts-only
```

Add `--require-relay-manager-v2` to check a candidate release as a pair. This checks the
frontend contract marker and the backend's scoped validation of an exact public relay draft.
The same check runs after the main-branch deployment. It does not sign or publish an event.

The check uses an optimizer preview and a deliberately invalid verifier signature that cannot dial relays. It fails on HTTP 403 and logs outer and upstream Ray IDs where available. The normal hosted smoke stays in CI. Automating the alternate path requires the production owner to provision the controlled runner and approve its egress. Standard Bot Fight Mode does not support a path-specific WAF Skip rule. Keep controlled execution separate from untrusted pull request code.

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

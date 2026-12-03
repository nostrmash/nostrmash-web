# Relay Manager

Open **Network → Relay Manager**. Connect a Nostr browser signer or choose **Inspect a public account** and enter a public key. Profile pages also link to account inspection. You can connect a mobile or remote signer using its NIP-46 connection link. Remote sessions live in memory and end when you leave the manager or disconnect. A read-only preview can recommend and validate a draft. Applying a change requires a signer that controls the account.

## Configure and review

**Your relays** shows each WebSocket address once with its inbox, outbox, direct-message and search memberships. The count of unique addresses and the count per role describe the effective lists shown on screen. A relay can serve multiple roles. Signed observations have a separate label from the NostrMash index. An explicitly empty modern list takes precedence over legacy declarations. A missing public list can coexist with relays configured locally in a Nostr app.

Choose **Optimize my relays** for a modern list, **Upgrade my relays** for an older format, or **Set up my relays** when no public list was found. The upgrade publishes a new modern public list and preserves the original follows event. For incomplete or conflicting sources, **Check signed public lists** samples public sources without authenticating. Deleted lists require explicit restoration review.

Balanced is the default goal. **Choose a goal or add optional roles** offers Creator, Privacy, Minimal, Decentralization and Custom, along with optional messaging and search lists. Advanced constraints include counts, pinned relays and other requirements. Favorites, blocked relays, custom sets, Marmot, encrypted client-only storage and Blossom appear under **Advanced lists and evidence**. Blossom addresses are media storage servers.

**Edit manually** uses the same membership layout. Add a relay to a chosen role, change one membership, or remove all memberships for an address. Undo or reset the draft as needed. Pins and exclusions guide the next recommendation. **Validate draft** asks the backend to validate the exact endpoint set. You can also edit a recommendation and validate those changes. If the index is temporarily unavailable, signed public inspection and unsigned editing remain available. Once the service returns, validation applies the edits to the newly loaded configuration.

Review highlights added and removed relays before showing the complete proposed configuration. Observed overlap measures the relay lists published by accounts in the sample. Delivery depends on the relays people and apps use. Detailed scoring, source fields and publication destinations remain available in the review. An eligible subset of lists can be reviewed and applied after a new validation for that exact scope.

## Apply and verify

The workflow bar stays visible during Configure, Review, and Apply & verify. **Apply configuration** starts the current-source checks. When the approved replacement and destinations still match, the next action is in the signer. If a checked source, patch, requirement or destination changes, the review shows what changed and asks for renewed approval. First-time lists and restorations ask for creation or restoration consent after the signed source check.

The result distinguishes relay acceptance, retrieval of the signed event, sampled agreement about the latest version, and visibility in the NostrMash index. Use **Verify sample again** for read-back. If a transmission can safely be retried, **Retry unaccepted relays** checks current evidence and sends the same signed event to the approved targets. **Publication history** can recheck previously sent events after a reload without restoring publication authorization.

- **Apply configuration** checks signed relay sources, the account blocklist and signed deletions, then asks the backend to validate the exact request scope. Public inbox, outbox and applicable Marmot dependencies share one kind 10002 event. Choosing a subset reruns the backend validation with the same constraints.
- The browser reads up to four configuration versions per kind. It then asks the same bounded relay sample for kind 5 events tagged with the applicable coordinates or the exact candidate, indexed and previously signed event IDs. Two distinct hosts must complete both rounds. Signed positive evidence received before timeout still counts as evidence. Filter mismatches or responses at the record limit cannot establish a complete sample.
- The newest independently available surviving event wins under NIP-01 ordering. An event-ID deletion covers its specific target. A coordinate deletion covers every matching version through its timestamp. A surviving older version is a replacement source only when the index and signed evidence establish its precedence. An unavailable indexed winner or unresolved blocklist prevents publishing.
- Creation and recreation require the scoped application contract and explicit owner authorization after source discovery. Recreation requires matching signed deletion evidence and a timestamp above its floor. A previously deleted blocklist can be used as empty only when the signed deletion and the sample establish that no applicable blocklist survives.
- The browser checks the exact signer response and refreshes source and blocklist evidence again before its first network send. Publication and retry independently compare the list’s members and destinations with the current blocklist. Changed authority withdraws retry authorization and preserves previous acknowledgements.
- Relay acknowledgements, exact event retrieval, sampled latest-version agreement and the NostrMash index each have their own status. The browser checks the exact event when the service sample is incomplete. A known conflict has priority over the indexed copy and acknowledgements. Receipt recovery performs read-back only.
- **Publication history → Previous relay list** shows the last signed membership snapshot available for a replacement published from this browser. Public inbox, outbox, DM and search replacements can load that snapshot into a new draft for review. Restoring it uses the usual source checks and a fresh signature. Saved relay outcomes include the time of the verification sample and the observations for each relay.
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

The **Relay Manager production probe** runs every 15 minutes and records first-attempt timings for account lookup, recommendations, exact draft validation and signature verification. Operators can run the same check from a controlled network with `node scripts/prod-validate.mjs https://nostrmash.com --relay-flow-only`. The GitHub workflow uses `RELAY_MANAGER_PROBE_RUNNER` when configured and includes the measured results in its summary. Track success and latency across runs before declaring an availability or latency target met. A runner that encounters a Cloudflare challenge reports the failure and its Ray IDs.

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

The mobile browser checks run Android Chromium and iPhone WebKit profiles. The remote-signer test exchanges encrypted NIP-46 messages with a disposable signer and verifies that publication occurs only after review. For a physical-device release check, use a test account and a signer app on each platform. Exercise first-time preview and authorization, signer rejection, a successful replacement and receipt recovery after reloading. Check the same flow with VoiceOver or TalkBack enabled.

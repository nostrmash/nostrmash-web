# Relay Manager

Open **Network → Relay Manager**, enter an npub, or open **Inspect relay configuration** from a profile. The workspace shows the inspected account and the signer separately. Anyone can inspect a public configuration and preview changes. Applying changes requires a NIP-07 signer for that account.

## Inspect, edit and review

The workspace shows public inbox and outbox, direct messages, search and any public outbox used for Marmot KeyPackage discovery. A missing public declaration can coexist with locally configured relays. An explicitly empty modern list takes precedence over legacy declarations. If the index is incomplete, **Check signed public lists** samples public sources without authenticating. Evidence from a bounded relay sample can reveal an event missing from the index. Other relays may have additional copies.

The primary action depends on the account. A legacy-only account can upgrade from its effective inbox and outbox. The upgrade publishes a new kind 10002 and preserves the existing kind 3 follows event. The manual editor can retain existing endpoints, change memberships, or set a custom publishing relay in the public outbox. A deleted list requires separate restoration review. Favorites, blocked relays, custom sets, encrypted client-only storage and Blossom appear under other lists and evidence.

Balanced is the default strategy. The other strategies favor publication and reach, privacy evidence, fewer connections, operator diversity, or custom constraints. Public roles are selected by default. Optional roles can be selected independently. Review shows additions, removals, retentions and outstanding requirements. Declared overlap measures overlap with observed declarations. Event delivery is outside that measurement.

## Apply and verify

- **Apply configuration** checks signed relay sources, the account blocklist and signed deletions, then asks the backend to validate the exact request scope. Public inbox, outbox and applicable Marmot dependencies share one kind 10002 event. Choosing a subset reruns the backend validation with the same constraints.
- The browser verifies hashes and signatures, applies NIP-01 ordering and checks author-signed deletions. A bounded sample requires at least two distinct relay hosts to complete. Positive signed observations from incomplete responses can still invalidate a proposal.
- Creation and recreation require the scoped application contract and explicit owner authorization after source discovery. Creation requires a sampled absence of an applicable current event or deletion. Recreation requires matching signed deletion evidence and a timestamp above the deletion floor. Changed evidence, operation, patch or targets require renewed review.
- The browser validates the signer’s returned event against the exact review and checks sources again before publication. It publishes only the approved event and targets. Freshly selected outbox relays can receive the list alongside appropriate discovery relays. An optional consent in the target details permits NIP-42 authentication for those listed connections when a relay requires it.
- Relay acknowledgements, exact event retrieval, sampled latest-version agreement and the NostrMash index each have their own status. Each list has a separate outcome. An accepted event can be absent from an index while it catches up.
- The browser stores bounded public receipt metadata under the inspected public key. **Publication history** can recheck an exact event and clear local records. The signed event and authorization stay in memory. An in-session retry reuses that event after verifying current sources and allowed targets. Receipt recovery performs read-back only.

The frontend uses the backend `relay-config-v1` contract. Older backend responses can support conservative replacements. Exact-set validation, scoped group application, creation and recreation require the upgraded service. Frontend API types were generated from backend commit `2d44f9cbe324fda94842ab6e1753f44820414a79`. [Backend contract PR](https://github.com/nostrmash/nostrmash/pull/34)

## API and deployment

The same-origin handler accepts a fixed operation allowlist. Public data requests use the established upstream caches. Optimizer and verifier POSTs are limited to 64 KiB, use no-store and reject redirects in a Workerd-compatible way. Request payloads and signed sources stay out of request tracing and error telemetry. Browser signer operations use direct relay WebSockets.

The historical hosted verifier request reached the Worker and returned an upstream denial. The hosted rerun reproduced it and Cloudflare Security Events recorded a Bot Fight Mode managed challenge on `api.nostrmash.com/api/v1/relays/verify` at 13:37:32 UTC on December 2, 2026, Ray `a63aba0fb805898e`. The outer failed response had Ray `a63aba33df02de80-LAX`. Normal Chromium requests returned HTTP 200 and no-store for both operations. The validation script reports both correlation IDs when available. Standard Bot Fight Mode sits outside WAF Skip rules. If the zone moves to a bot protection tier and routing path that supports scoped exceptions, match verified validation identity, the API host, POST and the two relay paths, and skip only the bot challenge for that traffic. Existing protection remains configured. [Hosted validation rerun](https://github.com/nostrmash/nostrmash-web/actions/runs/46065906753/job/143503337885) · [Cloudflare Security Events](https://developers.cloudflare.com/waf/analytics/security-events/) · [Bot Fight Mode limitations](https://developers.cloudflare.com/bots/get-started/bot-fight-mode/#limitations)

## Controlled browser checks

`pnpm exec playwright test e2e/relay-manager.spec.ts` runs the deterministic browser fixture scenarios. Set `RELAY_MANAGER_ARTIFACTS=1` to record screenshots and videos. Fixtures publish only to controlled Playwright WebSockets. The optional **Go API integration** scenarios require `PLAYWRIGHT_API_BASE_URL` and `RELAY_MANAGER_REAL_VERIFIER` pointing to isolated loopback API instances and `RELAY_MANAGER_REAL_FIXTURES` pointing to the backend’s synthetic account fixture file. Only the isolated verifier uses the backend test setting that permits loopback relay URLs. The verified events come from two loopback WebSocket replicas of the controlled browser publication.

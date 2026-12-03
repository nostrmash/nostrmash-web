# Relay Manager redesign evidence

## What caused the repeated confirmation and scroll

The old workspace focused its heading whenever the proposal object changed. Apply reloaded the current account and reoptimized against independently verified evidence, then stored a new proposal object even when the approved patch still matched. Heading focus used default browser scrolling. A second focus change fired when the first signed event arrived, even before a relay had accepted it. The Apply control followed a long comparison and was sticky only at small widths. Account navigation was separate from the apply operation.

The old approval fingerprint compared ordered recommendation results and advisory warnings alongside signed-event fields and requirements. A refresh could change the order, confidence or wording and send the user back through approval. The new comparison uses exact event content and tag order, relevant source and deletion identity, mandatory requirements, shared lists, blocklist evidence and the approved relay sets. Proof of an already reviewed deletion can satisfy a routine source check. A changed applicable deletion, source, patch, requirement or destination still triggers review. The signing and post-signing checks continue to validate the current evidence and the exact payload.

## Information architecture

- **Connect or inspect** presents one account connection action, a read-only path and optional explanations.
- **Configure** brings effective relay memberships, optional role status, recommendations and exact editing together. Advanced lists, constraints and evidence are disclosures.
- **Review** shows affected lists, additions and removals, and options to adjust the draft. Renewed consent appears within this stage.
- **Apply and verify** presents real operation progress and a per-list result. The signed list, acceptance, retrieval, latest-version agreement and index each have their own status.

## Screenshots and demonstrations

The production onboarding screenshot is read-only. All configured-account examples use disposable test accounts and controlled relays. Signer dialogs are simulated in the automated recordings.

| Screen or workflow   | Browser evidence                                                                                                                                          |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Before               | [Production onboarding](before-production.jpg), [desktop configuration](before-configuration.jpg)                                                         |
| After                | [Desktop onboarding](after-onboarding.jpg), [desktop configuration](after-configuration.jpg)                                                              |
| Multiple memberships | [Nine dual-role relays on desktop](unified-relays-1440.jpg), [the same account on mobile](unified-relays-390.jpg), [mobile light theme](mobile-light.jpg) |
| First-time setup     | [Mobile review](first-list-review-mobile.jpg), [verified result](first-list-published-mobile.jpg), [complete browser recording](first-time.webm)          |
| Existing account     | [Review](existing-review.jpg), [verified result](replacement-outcome-1440.jpg), [one-apply browser recording](existing-optimization.webm)                 |
| Manual edit          | [Outbox review](manual-review-desktop.jpg), [publication result](manual-published-desktop.jpg), [complete browser recording](manual-edit.webm)            |
| Partial publication  | [Separate public and messaging results](partial-publication-desktop.jpg)                                                                                  |

## Interaction counts

Counted browser actions end when the outcome is visible. The final **Back to my relays** action is optional. The signer test double returns a signature automatically. With a real signer, the user approves each configuration event and any separately permitted relay authentication.

| Workflow            | In-app actions                                                                                                                                                                                                               |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| First-time setup    | 5. Connect, set up, check sources from Apply, authorize creation, apply the authorized list.                                                                                                                                 |
| Routine replacement | 3. Connect, optimize, apply. A connected user starts with Optimize and Apply.                                                                                                                                                |
| Exact outbox edit   | 5 from the connected workspace, plus entering the relay address. Edit, add, remove a membership, validate, apply. The recorded test also exercises undo, repeats the removal and explicitly authorizes relay authentication. |

The instrumented browser runs reached the outcome in about 0.5–0.6 seconds for creation, 0.4 seconds for replacement and 0.6 seconds for the manual test. These are loopback fixture times with automated signer approval. The paced recordings add time for reading. The 11-case Go gate took about 2 minutes and 48 seconds, including its shared rate-limit pacing. These observations come from automated browser walkthroughs and visual inspection. They include no novice-user research. Expected live timing depends on the signer, relay availability, source completeness and backend rate limits.

## Security and usability coverage

The portable suite exercises first-time creation, both signing paths, signer declination, ownership mismatch, account switching during signing and sending, partial results, same-event retry, late blocklist changes, receipt recovery after reload and clear-history behavior. The long-review checks measure scroll position across Apply, signing and verification, double-submit the same button, confirm one signing request, and assert there is no success state before verification returns. The membership checks cover nine shared inbox/outbox addresses, accurate counts, absence of horizontal scrolling and compact findings.

The pinned Go gate checks legacy follows preservation, creation, restoration, exact manual editing, explicit empty replacement, exact-scope validation, deleted blocklist evidence, retained versions after a deletion, exclusion preferences, source conflicts and retry safety. It runs the actual Go optimizer and signature verifier against an isolated PostgreSQL database and synthetic WebSocket replicas. The suite asserts the verifier HTTP response, accepted copies, signed event kind and exact membership where applicable.

The Go verification captures show the signed event being retrieved and the sampled relays agreeing on the latest version for [first-time creation](go-api-missing.jpg), [exact replacement](go-api-replacement.jpg) and [legacy migration](go-api-legacy.jpg). The pinned backend revision is `f8fc6ac66b4ba7f6238034758cd196430946a597`.

Local validation ran formatting, lint, type checking, dependency audit, 849 unit tests with coverage, 95 portable Chromium browser tests, 10 mobile Chromium and WebKit scenarios, 11 pinned Go integration tests, the Next.js build and the OpenNext Worker build. Four macOS Discover screenshot comparisons also failed on the unchanged baseline, with the same screenshot mismatch categories. That check was run separately from the portable suite and its baselines were left as they were.

## Expert assessment

| Category                                | Weight | Score | Evidence                                                                                                                                              |
| --------------------------------------- | -----: | ----: | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| First-time comprehension and onboarding |    15% |   9.0 | Plain-language purpose and consent, one default path, optional explanations. No timed novice observation.                                             |
| Information architecture                |    15% |   9.3 | Effective roles share one workspace. Optional lists, evidence and constraints are progressively disclosed.                                            |
| Workflow clarity and efficiency         |    20% |   9.2 | A routine replacement has one Apply action. Stable controls and focused renewal handle long reviews and conflicts.                                    |
| Visual design                           |    10% |   8.8 | NostrMash typography and themes carry through to aligned relay rows, with room to simplify dense advanced detail further.                             |
| Current configuration readability       |    10% |   9.5 | Nine shared addresses produce nine rows, nine inbox memberships and nine outbox memberships on both test widths.                                      |
| Recommendation and editing usability    |    10% |   9.0 | Balanced works without visiting options. The exact editor reuses the same roles and supports undo, reset and preferences.                             |
| Publication feedback and recovery       |    10% |   9.1 | Per-list results separate acceptance, retrieval, latest agreement and indexing. Conflict and recovery paths are exercised.                            |
| Mobile usability and accessibility      |    10% |   8.8 | Browser and keyboard checks cover the sticky action and responsive memberships. Physical-device screen-reader and real signer tests are still needed. |
| Weighted total                          |   100% |  9.11 | Expert assessment supported by controlled browser and integration evidence.                                                                           |

Full confidence in the onboarding and accessibility scores requires genuine first-time users and assistive-technology testing. Public relay availability and production behavior were outside the signed test scenarios.

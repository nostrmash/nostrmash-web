# Frontend technology cross-pollination

This note records the December 2026 evaluation of Watchdog and SmartFlowSocial practices against NostrMash-web. The Explorer remains a server-rendered public Next.js application on OpenNext/Cloudflare. Sibling packages are not shared at runtime.

Baseline revision: `7463dc2` on `main`.

## Baseline measurements

Recorded locally on Node 24.9.0 and pnpm 10.18.1 before dependency changes:

| Check             | Result                                            |
| ----------------- | ------------------------------------------------- |
| `pnpm validate`   | passed                                            |
| `pnpm test`       | 171 files, 1034 tests passed                      |
| `pnpm build`      | passed on Next.js 16.5.3                          |
| Client JavaScript | 43 files, 2,475,021 raw bytes, 787,487 gzip bytes |

These figures are local build artifacts. They are not production Worker CPU or billed-cost measurements.

## Adopted

### Base UI dialogs

`@base-ui/react` 1.10.0 now owns the image lightbox and the mobile search overlay. Those were the two custom `role="dialog"` surfaces. Base UI supplies Escape handling, focus trapping, modal semantics, and focus restoration.

Native buttons, links, inputs, and the `<details>` tab overflow menu stay native. Search suggestions keep the existing combobox and listbox keyboard model. Relay Manager confirmation remains an in-page review, not a modal.

Base UI runs under `CSPProvider disableStyleElements`. The site CSP already allows `style-src 'unsafe-inline'` because Tailwind sets style attributes. The provider still avoids injecting style tags.

### API evidence

OpenAPI generation reads a pinned `nostrmash/nostrmash` revision from `lib/types/generated/openapi-source.json`. The current pin is the merged backend `main` revision `df62249727c4320ca06fdf60eaba117b02b2f02b` from PR #249, digest `9235530a0d5270ce8211fcd30c79b5a8ee6e05773303833824e6532e7a5d0a6b`. The published artifact `nostrmash-openapi-df62249727c4320ca06fdf60eaba117b02b2f02b` contains the same OpenAPI bytes.

`pnpm generate:api-types` and `pnpm check:api-types` verify the digest, write or compare deterministic `openapi-typescript` output, and clean temporary files. Sources are a verified local file, a published artifact directory or tarball, or the GitHub blob at the pinned revision. CI runs the check on every pull request.

Malformed profile pubkeys, event IDs, and relationship identities are dropped. Nested engagement counts keep genuine zeroes and omit unknown or malformed values. Batch count rows with a non-hex event id or a non-available status are not promoted. Last-known-good fallback is unchanged and still labelled stale.

## Deliberately rejected

| Candidate               | Decision                                                                                                                                                                                              |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lucide React            | The Explorer has a small set of bespoke SVGs. A new icon runtime would not reduce meaningful maintenance.                                                                                             |
| React Hook Form         | Relay Manager already uses controlled native fields and a dedicated constraint model. Rewriting that workflow would add a client dependency without a demonstrated accessibility or correctness gain. |
| TanStack Query          | Search suggestions already debounce and abort. Public pages are server-rendered and cached by Next.js, last-known-good storage, and the Worker. A global query client would duplicate that cache.     |
| Radix                   | Watchdog rejected Radix Dialog under a strict style policy because it injects a dynamic scroll-lock stylesheet. Base UI is the compatible overlay primitive.                                          |
| Global client providers | The root layout stays a Server Component. Dialog state remains inside the existing client islands.                                                                                                    |

## Toolchain

Current pins: Node engines `>=20.19.0 <22 || >=22.12.0 <23 || >=23.2.0`, pnpm 10.18.1, TypeScript 5.9.3, ESLint 9.39.4, Next.js 16.5.3.

Dependabot still ignores TypeScript, ESLint, and `@types/node` majors because TS 7 / ESLint 10 broke Next 16.2.x. Next 16.5.3 changes that picture:

- TypeScript 6 is within `eslint-config-next` 16.5.3 (`typescript: >=4.8.4 <6.1.0`).
- TypeScript 7 cannot replace the `typescript` package; lint still needs the TypeScript 6 API.
- ESLint 10 is supported by `eslint-config-next` 16.4+, but it requires Node `^20.19.0 || ^22.13.0 || >=24`. This repository still allows Node 22.12, and Docker pins Node 22.24.
- Watchdog and SmartFlowSocial use Node 26 and pnpm 12. This Explorer still ships on Node 22 LTS in CI and Docker.

Qualified follow-up, not this change: TypeScript 6 on the current ESLint 9 line; ESLint 10 only after raising the Node 22 floor to 22.13; Node 26 and pnpm 12 as separate compatibility work. Do not remove the Dependabot major ignores until those upgrades are qualified.

## After measurements

Recorded locally on the same Node 24.9.0 and pnpm 10.18.1 after the Base UI dialog change:

| Check                           | Result                                            |
| ------------------------------- | ------------------------------------------------- |
| `pnpm build`                    | passed on Next.js 16.5.3                          |
| Client JavaScript               | 43 files, 2,534,576 raw bytes, 807,755 gzip bytes |
| Delta versus baseline           | 0 files, +59,555 raw bytes, +20,268 gzip bytes    |
| `pnpm test`                     | 173 files, 1046 tests passed                      |
| `CI=true pnpm test:e2e`         | 113 passed, 15 skipped                            |
| Relay Manager mobile Playwright | 10 passed                                         |
| `pnpm cf:build`                 | passed on OpenNext 1.21.1                         |
| `pnpm audit:deps`               | no known vulnerabilities                          |

The client-JavaScript increase is the Base UI dialog runtime on the existing client islands. It is a local transfer measurement, not a production Worker CPU or billed-cost result.

Linux arm64 workerd qualification compared `7463dc2` with the candidate under Node 22.24.0, pnpm 10.18.1, and the same mock fixture. Four matched passes kept identical origin-call counts, cache counters, and HTML byte sizes. Quiet passes measured 7.66s versus 7.74s and 7.78s versus 7.67s of local workerd CPU after the focused render workload. Two later passes showed host-wide latency movement on both revisions. These are local workerd measurements, not billed Cloudflare CPU.

Matched local HTML responses against the mock API kept the same status and byte size on Discover, search, trending notes, a note, a profile, relays, stats, and Relay Manager. Local `next start` timings stayed in the same few-millisecond range and are not Worker CPU measurements.

## Visual evidence

`pnpm test:visual` writes `artifacts/visual-evidence/` with commit identity, browser version, viewport, theme, and overflow findings. Default browsers are Chromium and WebKit. Firefox runs when `VISUAL_BROWSERS` includes it. The harness rewrites same-origin HTTPS asset requests back to the local HTTP server so `upgrade-insecure-requests` does not strip CSS in WebKit and Firefox. Native Safari is not claimed.

Local qualification captured 148 before views from `7463dc2` and 148 after views from the final candidate in Chromium 160.0.8195.19 and WebKit 27.2, covering both themes at 1440, 768, and 390 widths. 146 views were pixel-identical. The two Chromium dialog captures differed by at most one channel value on a few hundred pixels: the mobile search overlay kept the same layout, and the lightbox capture showed the failed mock image. Firefox failed to launch on this Darwin host (`Could not find profile folder`) and is qualified in Ubuntu CI instead. Native Safari is not claimed.

## Remaining limitations

Handwritten `lib/types/api.ts` remains the Explorer UI contract. Generated OpenAPI types are now pinned and reproducible, and they are used where the path contract is authoritative. Replacing the handwritten types wholesale would be a separate contract migration.

Soft-parse still returns the original payload when a schema mismatches, so the UI can degrade while the API evolves. Identity checks fail closed for malformed pubkeys.

The tab overflow menu is still a native `<details>` control. Current public pages keep every activity tab visible, so the visual harness did not open that menu.

## Rollback

- Dialogs: revert the Base UI dependency and restore the previous lightbox and mobile search overlays.
- Evidence: restore `strictHexPubkey: false` and the previous identity checks.
- OpenAPI pin: restore the previous pin, generator, and `generate:api-types` command.
- Visual script and CI artifact upload can be removed independently.

# NostrMash Web

[![CI](https://github.com/nostrmash/nostrmash-web/actions/workflows/ci.yml/badge.svg)](https://github.com/nostrmash/nostrmash-web/actions/workflows/ci.yml)
[![License: Unlicense](https://img.shields.io/badge/license-Unlicense-blue)](LICENSE)

Public explorer for [NostrMash](https://nostrmash.com) ([repository](https://github.com/nostrmash/nostrmash)). Search notes and profiles, and browse trends, relays, and network stats. The site reads the NostrMash API and does not talk to relays itself.

NostrMash maintains several standalone Nostr developer utilities. They can be used independently of NostrMash Core. One of them is the [Nostr Read Gateway](https://github.com/nostrmash/nostr-read-gateway).

## Stack

- Next.js 16 App Router
- React 19
- TypeScript
- Tailwind CSS v4
- Cloudflare Workers deployment via OpenNext

## Routes

| Route                              | Purpose                               |
| ---------------------------------- | ------------------------------------- |
| `/`                                | Discovery home                        |
| `/search`                          | Search notes and profiles             |
| `/profiles/[pubkeyOrNpub]`         | Profile detail and activity           |
| `/notes/[eventId]`                 | Note detail and thread                |
| `/trending`                        | Trending hub                          |
| `/trending/notes`                  | Trending notes                        |
| `/trending/profiles`               | Trending profiles                     |
| `/trending/hashtags`               | Trending hashtags                     |
| `/trending/domains`                | Trending domains                      |
| `/trending/long-form`              | Trending articles                     |
| `/trending/pictures`               | Trending pictures                     |
| `/trending/videos`                 | Trending videos                       |
| `/trending/shorts`                 | Trending shorts                       |
| `/discovery/conversations/hot`     | Conversations, under Notes            |
| `/live`                            | Live activities, under Media          |
| `/discovery/profiles/rising`       | Rising profiles                       |
| `/hashtags/[hashtag]`              | Hashtag detail                        |
| `/hashtags/[hashtag]/notes`        | Notes for a hashtag                   |
| `/domains/[domain]`                | Domain detail                         |
| `/domains/[domain]/notes`          | Notes for a domain                    |
| `/relays`                          | Relay explorer                        |
| `/relays/[relayHost]`              | Relay detail                          |
| `/relays/health`                   | Relay health                          |
| `/relays/popular`                  | Public and DM relay adoption          |
| `/relays/probe-health`             | Redirects to `/relays/health#connect` |
| `/stats`                           | Network and content stats             |
| `/methodology`                     | How to interpret the index            |
| `/about`                           | About NostrMash                       |
| `/developers`                      | Public API and Open Ranking           |
| `/me`                              | Your view                             |
| `/day/[date]`                      | Notes for one day                     |
| `/badges/[address]`                | Badge detail                          |
| `/goals`                           | Goals                                 |
| `/polls`                           | Polls                                 |
| `/groups`                          | Groups                                |
| `/groups/[relayHost]/[...groupId]` | One group                             |
| `/curation-sets`                   | Curation sets                         |
| `/curation-sets/[address]`         | One curation set                      |
| `/embed/notes/[eventId]`           | Embeddable note                       |
| `/discovery/notes/bookmarked`      | Bookmarked notes                      |
| `/discovery/notes/zapped`          | Zapped notes                          |
| `/discovery/profiles/followed`     | Followed profiles                     |
| `/discovery/profiles/supported`    | Supported profiles                    |
| `/stats/activity`                  | Activity stats                        |
| `/stats/communities`               | Community stats                       |
| `/stats/moderation`                | Moderation stats                      |
| `/stats/people`                    | People stats                          |
| `/stats/relays`                    | Relay stats                           |
| `/stats/zaps`                      | Zap stats                             |

Primary nav: Discover, Network, Stats, and Your view (`/me`). Methodology is in the footer.

Route handlers, not pages: `/api/search/suggest`, `/api/discovery-window/unsupported`, `/api/oembed`, `/api/link-preview`, `/feeds/*.xml`, `/img`, and `/video-frame`.

Design notes that are not the operator guide: `docs/product-plan.md`, `docs/product-design.md`, and `docs/discover-art-directions.md`.

## API contract

The web app consumes the existing NostrMash public REST API (for example `/api/v1/search`, `/api/v1/profiles/{pubkey}`, `/api/v1/discovery/*`) and keeps business logic in the backend. It does not talk to Nostr relays directly.

Set your API base URL in `.env.local`:

```bash
cp .env.example .env.local
```

`.env.example` points at `http://localhost:8080`, which is a local [NostrMash](https://github.com/nostrmash/nostrmash) API (`make` / Docker in that repo). The production Worker var is `https://api.nostrmash.com`. `pnpm generate:api-types` regenerates types from the pinned OpenAPI revision in `lib/types/generated/openapi-source.json`. `pnpm check:api-types` fails when the committed types differ from that pin. The generator accepts `--source`, `--artifact`, or the immutable GitHub blob; it does not read a sibling working tree.

## Local development

Use Node.js 26.14.0 (`.nvmrc`) and pnpm 12.30.1. Install the exact pnpm version from `package.json` or install Corepack separately and enable its pnpm shim. Node.js 26 does not bundle Corepack.

See [frontend toolchain](docs/frontend-toolchain.md) for the compiler, framework, and dependency compatibility policy.

```bash
pnpm install --frozen-lockfile
cp .env.example .env.local
pnpm dev
```

`pnpm install` without `--frozen-lockfile` is fine while you are changing dependencies. CI installs with `--frozen-lockfile`.

The dev server is Next.js (`pnpm dev`). Vite is only the Vitest runner. Production is the OpenNext Worker, not the Vite or Next dev server.

## Quality checks

```bash
pnpm validate
pnpm test
pnpm audit:deps
pnpm build
pnpm test:visual
```

`pnpm validate` runs format check, lint, and typecheck. `pnpm check:api-types` verifies the generated OpenAPI types. `pnpm audit:deps` prints every advisory and fails on ones that are not listed, with a reason, in `security/accepted-advisories.json`. `pnpm test:visual` writes local screenshot evidence under `artifacts/visual-evidence/`. The evaluation notes are in `docs/frontend-cross-pollination.md`.

## Cloudflare deployment

See [public-edge observation](docs/public-edge-observation.md) for the monitoring limitation and how to interpret release and public-probe outcomes.

OpenNext and Wrangler config live in:

- `open-next.config.ts`
- `wrangler.jsonc`

Useful scripts:

```bash
pnpm cf:build
pnpm cf:preview
pnpm cf:deploy
```

`pnpm cf:deploy` is `wrangler deploy --keep-vars`, so dashboard vars are kept. Other scripts: `cf:typegen`, `prod:validate`, `test:e2e`, `generate-icons`, `generate:api-types`.

Before deploy, make sure you have:

- an account-owned Cloudflare API token in GitHub, not `wrangler login`
- created the R2 bucket named in `wrangler.jsonc` (`nostrmash-web-opennext-cache`, binding `NEXT_INC_CACHE_R2_BUCKET`)
- set `NOSTRMASH_API_BASE_URL` and `NEXT_PUBLIC_SITE_URL` (the checked-in `wrangler.jsonc` already sets the production values)
- the `WORKER_SELF_REFERENCE` service binding (`nostrmash-web`), the Images binding, and the `SUGGEST_RATE_LIMITER` rate limit (`namespace_id` is account-specific)

PRs target `main`. Quality, OpenNext and browser checks qualify merges. The release commit must also pass both offline Docker checks. Merging a PR does not deploy. Publish an immutable `vMAJOR.MINOR.PATCH` release for the exact qualified SHA. Use numbered `-rc.N` prereleases only for intentional production candidates. The production workflow checks Cloudflare credentials with the existing preflight.

The preflight calls `wrangler whoami` and `wrangler r2 bucket info`. It does not create the bucket and it does not deploy. Create `nostrmash-web-opennext-cache` in the same account before the first deploy. OpenNext still tries to populate that bucket during deploy.

### GitHub secrets

Repository secrets were not copied when this repository moved to the `nostrmash` organization. Add these on the **production** environment, because the deploy job sets `environment: production`.

1. Open `https://github.com/nostrmash/nostrmash-web/settings/environments`.
2. Open `production`.
3. Add environment secrets, not repository variables:
   - `CLOUDFLARE_API_TOKEN`
   - `CLOUDFLARE_ACCOUNT_ID` (the 32-character account id from the Workers overview)
4. Optional build secrets, if Sentry source maps should upload: `SENTRY_AUTH_TOKEN`, `SENTRY_ORG`, `SENTRY_PROJECT`, `NEXT_PUBLIC_SENTRY_DSN`.

Create the token at `https://dash.cloudflare.com/profile/api-tokens` as an **account-owned** custom token limited to this one account. `wrangler login` cannot express these scopes. Minimum permissions:

- Account, Workers Scripts, Edit (Workers Editor). The Worker `nostrmash-web` must already exist, or the token also needs permission to create it.
- Account, Workers R2 Storage, Edit. OpenNext provisions and writes the cache bucket. Workers Editor alone does not grant that R2 API call.
- Account, Account Settings, Read, so the preflight can confirm the account id.
- Account, Cloudflare Images, Edit, for the `IMAGES` binding if that binding is not already attached.

Do not grant every account. Do not put the token in the repository. Zone, Workers Routes, Write is required only if a later deploy adds or changes a route. The checked-in `wrangler.jsonc` has no routes.

Publishing the release starts `release-deploy.yml`. If an automation used `GITHUB_TOKEN` to publish, dispatch the workflow on `main` with that release's numeric `release_id`. The workflow confirms the active deployment, Worker version and authenticated render for the exact source SHA. A replay verifies those identities without installing, rebuilding or uploading. The separate production probe observes anonymous public ingress after each verified rollout or replay. Workers Builds uses a production dry run. Existing branch previews stay independent.

For emergency rollback, pause new release dispatches and use **Cloudflare → nostrmash-web → Deployments** to restore the previous qualified Worker version. Verify public pages and the API contract, record the restored version, then resume with a higher qualified release. Keep configuration and bindings in place.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). This project follows the [Code of Conduct](CODE_OF_CONDUCT.md). Report security issues through [SECURITY.md](SECURITY.md).

## License

Released into the public domain under the [Unlicense](LICENSE).

Popular Relays uses the backend's scoped adoption snapshot. Before deploying a
web build that uses it, request `GET /api/v1/relays/popular?limit=1&scope=public`
and repeat for `public_inbox`, `public_outbox`, and `dm_inbox`. Each must
respond with HTTP 200 and echo the requested `scope`.

For the ranking comparison use a read-only database account and the backend
checkout containing the scoped API. The command outputs the union of both
top 25s, ordered by largest rank change, from one repeatable-read snapshot.

```sh
cd ../nostrmash
READONLY_DATABASE_URL='postgresql://…' go run ./scripts/popular-relays-audit > popular-relays.csv
```

A blank rank means the endpoint is outside that ranking's eligible population.
Compare the snapshot counts with the current effective counts to detect
changes since the last statistics refresh. A relay absent from Registry has
no discovery count. A count below three explains an otherwise eligible
endpoint missing from one ranking. The Registry's `last_seen_at` is an activity
timestamp shared by Registry writers. The older discovery counter has no
per-relay refresh timestamp. A residual between discovery and the current
modern-public-or-DM count can reflect this age difference or differences
between the discovery projection and Relay Intelligence's effective,
synthetic-identity-filtered projection. The report leaves that residual
unattributed and makes no inference about which accounts are bridges.

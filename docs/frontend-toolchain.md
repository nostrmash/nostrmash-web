# Frontend toolchain

The December 2026 convergence baseline is `669fa3a87eb46dd3afe2df8c6224a2f87ff37caa`. The Explorer uses Next.js 16.5.3, React and React DOM 19.3.1, Base UI 1.10.0, Tailwind and its PostCSS adapter 4.3.5, OpenNext 1.21.2, and Wrangler 4.176.0. Vitest and its coverage package are both 5.1.2.

## Runtime and package manager

Use Node.js 26.14.0 and pnpm 12.30.1. GitHub Actions reads `.nvmrc`. Workers Builds reads the same version file and the exact `packageManager` field. The standalone Docker image pins the multi-platform Node image digest. Its runtime starts the traced Next.js server directly. The Docker job checks native Linux AMD64 and ARM64, with a read-only container and networking disabled. It verifies startup, loopback HTTP health and a real Sharp WebP conversion. Cloudflare executes the application in workerd. Node provides the build and standalone runtime. [Workers Builds image and version selection](https://developers.cloudflare.com/workers/ci-cd/builds/build-image/)

The pnpm lockfile records the pinned manager in a separate YAML document. Existing overrides and the generator peer allowance live in `pnpm-workspace.yaml`. The install uses the registry-verified platform packages for esbuild and workerd without their install scripts. Verify the frozen lockfile and deployment artifacts on the target architecture.

## TypeScript

Use the conventional TypeScript 6.0 compiler (`~6.0.3`). TS 6 changes the default ambient type list to empty, so the project explicitly loads the Node declarations. Next generates its route types as before. Strict mode, unchecked-index diagnostics, and override checks are enabled. The project already uses bundled resolution and paths relative to `tsconfig.json`. It needs no deprecation suppression. `pnpm typecheck` invokes `tsc` directly and propagates its exit status.

Next.js 16.5.3 invokes the project compiler CLI for build typechecking. Its lint preset and `typescript-eslint` 8.76.0 support `>=4.8.4 <6.1.0` and consume the JavaScript compiler API. Dependabot keeps versions outside that supported range out of automated updates. TypeScript 7.1.2 was evaluated as a temporary standalone CLI. Its missing JavaScript compiler API still precludes using it as this project's `typescript` dependency. [Next.js TypeScript reference](https://nextjs.org/docs/app/api-reference/config/typescript) · [TypeScript 6 release notes](https://www.typescriptlang.org/docs/handbook/release-notes/typescript-6-0.html)

OpenAPI generation uses `openapi-typescript` 7.13.0, which declares TypeScript 5. The narrowly scoped pnpm allowance covers that generator with TS 6.0.3. The generator test and exact committed output check exercise the combination. Keep the SHA and digest checks in any generator upgrade and remove the allowance once a compatible upstream peer is available.

## ESLint

Use ESLint 9.39.5 with the Next.js 16.5.3 preset. In an isolated checkout, ESLint 10.17.0 ran the repository's lint command, and representative TS, TSX, and MJS configurations kept their enabled rules. The resolved package graph still reported unsupported ESLint 10 peers for `eslint-plugin-import` 2.32.0, `eslint-plugin-react` 7.37.5 and `eslint-plugin-jsx-a11y` 6.10.2. Next's import resolver also inherits the import plugin's peer constraint. React Hooks 7.1.1, the Next plugin, `typescript-eslint` and the Prettier configuration accept ESLint 10. Reconsider the major once the Next preset resolves supported releases for all three blockers. Keep the accessibility, React and typed rules active. [ESLint 10 migration guide](https://eslint.org/docs/latest/use/migrate-to-10.0.0)

The Node 22 declaration package satisfies Vitest's declared peer. Retaining those declarations during the runtime migration avoids adding newer Node APIs to code that also runs under workerd.

## Dependency maintenance

`pnpm audit:deps` audits the full lockfile and the production dependency graph. A development exception requires the exact GHSA ID and package, `exposure` set to `development-only`, a `reason` documenting the reachability review, and `expiresOn` as a UTC date in `YYYY-MM-DD` form. An exception expires at the start of that date. Check the actual Worker bundle and standalone output before deciding exposure because build tooling can ship dependencies into those artifacts. Production findings, Vite findings, stale or expired dispositions, and unavailable audit reports fail the gate.

Keep the Next.js version aligned with `eslint-config-next`, React with React DOM, and Vitest with its V8 coverage adapter. The Vite override keeps the Vitest runner on the qualified Vite version. Keep the Sentry instrumentation stubs while the Node instrumentation loads WebAssembly in a way workerd rejects. Reconsider them after testing OpenNext build and local workerd startup without the overrides. Review the resolved lockfile and run both audit scopes before removing security overrides.

Vite 8.4.5, Wrangler 4.176.2 and two of Wrangler’s resolved packages failed pnpm 12’s default 24-hour release-age policy on December 21. Keep Vite 8.4.4 and Wrangler 4.176.0 for this stack. Reconsider the newer releases after December 22 at 18:22 UTC with a frozen install and renewed Worker qualification.

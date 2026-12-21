# Frontend toolchain

The December 2026 convergence baseline is `669fa3a87eb46dd3afe2df8c6224a2f87ff37caa`. The Explorer uses Next.js 16.5.3, React and React DOM 19.3.1, Base UI 1.10.0, Tailwind and its PostCSS adapter 4.3.5, OpenNext 1.21.1, and Wrangler 4.175.0. CI uses Node 22, Docker uses Node 22.24.0, and both use pnpm 10.18.1. Vitest and its coverage package are both 5.1.2.

## TypeScript

Use the conventional TypeScript 6.0 compiler (`~6.0.3`). TS 6 changes the default ambient type list to empty, so the project explicitly loads the Node declarations. Next generates its route types as before. Strict mode, unchecked-index diagnostics, and override checks are enabled. The project already uses bundled resolution and paths relative to `tsconfig.json`. It needs no deprecation suppression. `pnpm typecheck` invokes `tsc` directly and propagates its exit status.

Next.js 16.5.3 invokes the project compiler CLI for build typechecking. Its lint preset and `typescript-eslint` 8.76.0 support `>=4.8.4 <6.1.0` and consume the JavaScript compiler API. Dependabot keeps versions outside that supported range out of automated updates. TypeScript 7.1.2 was evaluated as a temporary standalone CLI. Its missing JavaScript compiler API still precludes using it as this project's `typescript` dependency. [Next.js TypeScript reference](https://nextjs.org/docs/app/api-reference/config/typescript) · [TypeScript 6 release notes](https://www.typescriptlang.org/docs/handbook/release-notes/typescript-6-0.html)

OpenAPI generation uses `openapi-typescript` 7.13.0, which declares TypeScript 5. The narrowly scoped pnpm allowance covers that generator with TS 6.0.3. The generator test and exact committed output check exercise the combination. Keep the SHA and digest checks in any generator upgrade and remove the allowance once a compatible upstream peer is available.

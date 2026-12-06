import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

// Run the actual probe against fixed responses, including the direct API call.
function validate(mixed: boolean) {
  const mock = `globalThis.fetch = async (url) => {
    if (${mixed} && new URL(url).pathname === '/robots.txt')
      return new Response('application error', {status: 500});
    return new Response('challenge page', {status: 403, headers: {
      'cf-mitigated': 'challenge', 'cf-ray': 'test-ray',
      'content-security-policy': "script-src 'nonce-test' 'unsafe-eval'"
    }});
  };`;
  return spawnSync(
    process.execPath,
    [
      "--import",
      "data:text/javascript," + encodeURIComponent(mock),
      "scripts/prod-validate.mjs",
      "https://fixture.invalid",
    ],
    { encoding: "utf8" }
  );
}

it("reports a challenge before interpreting a challenge page's CSP", () => {
  const result = validate(false);
  expect(result.status).toBe(2);
  expect(result.stderr).toMatch(/EDGE CHALLENGE +CSP nonce on home.*Ray test-ray/);
  expect(result.stderr).not.toContain("production script-src allows unsafe-eval");
});

it("keeps a genuine failure visible alongside challenged routes", () => {
  const result = validate(true);
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/FAIL +robots.txt.*HTTP 500/);
  expect(result.stderr).toContain("EDGE CHALLENGE");
});

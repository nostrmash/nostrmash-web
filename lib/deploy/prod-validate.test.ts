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

it.each([
  ["pass", "198.51.100.0/24", 0, "passed with independent observations"],
  ["challenge", "198.51.100.0/24", 2, "CONFIRMED PUBLIC-EDGE CHALLENGE"],
  ["challenge", "192.0.2.0/24", 3, "MONITOR INCONCLUSIVE"],
  ["pass", "192.0.2.0/24", 3, "MONITOR INCONCLUSIVE"],
  ["http-error", "198.51.100.0/24", 1, "APPLICATION CHECKS FAILED"],
] as const)("corroborates public reads (%s, %s)", (outcome, prefix, status, message) => {
  const origin = "https://fixture.invalid";
  const robots = [
    "User-agent: *",
    "Allow: /",
    "Disallow: /api/",
    "Disallow: /notes/",
    "Disallow: /profiles/",
    "Disallow: /search?",
    `Sitemap: ${origin}/sitemap.xml`,
  ].join("\n");
  const sitemap = [
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...["/", "/search", "/trending/notes", "/relays/health"].map(
      (path) => `<url><loc>${origin}${path}</loc></url>`
    ),
    "</urlset>",
  ].join("");
  const mock = `globalThis.fetch = async (url, init) => {
    const headers = new Headers(init.headers);
    if(headers.has("authorization") || headers.has("x-nostrmash-validate")) throw new Error("expected an anonymous probe");
    const path = new URL(url).pathname;
    if(path === "/cdn-cgi/trace") return new Response("ip=203.0.113.1\\ncolo=SFO\\n");
    if(path === "/data/network-info/data.json") {
      if (init.headers) throw new Error("validation credentials sent to network lookup");
      return Response.json({data:{asns:["64502"],prefix:${JSON.stringify(prefix)}}});
    }
    if(path === "/sitemap.xml") return new Response(${JSON.stringify(sitemap)},{headers:{"content-type":"application/xml"}});
    if(path === "/api/v1/discovery/notes/trending") return Response.json({window:"24h",notes:[]});
    if(path !== "/robots.txt") return new Response("unexpected check: "+path,{status:500});
    if(${JSON.stringify(outcome)} === "challenge") return new Response("",{status:403,headers:{"cf-mitigated":"challenge"}});
    if(${JSON.stringify(outcome)} === "http-error") return new Response("",{status:500});
    return new Response(${JSON.stringify(robots)},{headers:{"content-type":"text/plain"}});
  }`;
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "data:text/javascript," + encodeURIComponent(mock),
      "scripts/prod-validate.mjs",
      origin,
      "--confirm",
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        PRIMARY_EDGE_REPORT: JSON.stringify({
          network: { asns: ["64501"], prefix: "192.0.2.0/24", colo: "SEA" },
          observed: {
            "robots.txt": outcome === "challenge" ? "challenge" : "pass",
            "sitemap.xml": "pass",
            "public trending notes API": "pass",
            "CSP nonce on home": "pass",
          },
        }),
      },
    }
  );
  expect(result.status).toBe(status);
  expect(result.stdout + result.stderr).toContain(message);
});

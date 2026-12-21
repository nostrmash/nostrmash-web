import { describe, expect, it } from "vitest";

import { independentNetworks } from "./probe-network.mjs";
import { validateRobots, validateSitemap, validateTrendingNotes } from "./public-edge-content.mjs";
import { confirmEdgeReport } from "./public-edge-evidence.mjs";

const first = { asns: ["64500"], prefix: "203.0.113.0/24", colo: "PDX" };
const second = { asns: ["64501"], prefix: "198.51.100.0/24", colo: "SJC" };
const required = ["sitemap.xml", "robots.txt"];

describe("public-edge confirmation", () => {
  it("requires routed networks with distinct ASNs and non-overlapping prefixes", () => {
    expect(independentNetworks(first, second)).toBe(true);
    expect(independentNetworks(first, { ...second, asns: first.asns })).toBe(false);
    expect(independentNetworks(first, { ...second, prefix: "203.0.113.128/25" })).toBe(false);
    expect(independentNetworks(first, { ...second, prefix: "203.0.113.0/44" })).toBe(false);
  });

  it("requires both networks to deliver successful content for full public reads", () => {
    const observed = { "sitemap.xml": "pass", "robots.txt": "pass" };
    const primary = { network: first, observed };
    expect(confirmEdgeReport(primary, observed, second, required).status).toBe(0);
    expect(confirmEdgeReport(primary, {}, second, required)).toMatchObject({
      status: 4,
      missing: required,
    });
    expect(confirmEdgeReport(null, observed, second, required).status).toBe(4);
    expect(
      confirmEdgeReport(primary, { ...observed, "sitemap.xml": "challenge" }, second, required)
        .status
    ).toBe(3);
    expect(
      confirmEdgeReport(primary, { ...observed, "sitemap.xml": "network" }, second, required).status
    ).toBe(3);
    expect(
      confirmEdgeReport(primary, { ...observed, "sitemap.xml": "failure" }, second, required).status
    ).toBe(1);
  });

  it("confirms only the same challenge on independent networks", () => {
    const observed = { "sitemap.xml": "challenge", "robots.txt": "pass" };
    const primary = { network: first, observed };
    expect(confirmEdgeReport(primary, observed, second, required)).toMatchObject({
      status: 2,
      confirmed: ["sitemap.xml"],
    });
    expect(confirmEdgeReport(primary, observed, first, required)).toMatchObject({
      status: 3,
      confirmed: [],
    });
    expect(
      confirmEdgeReport(
        primary,
        { "sitemap.xml": "pass", "robots.txt": "challenge" },
        second,
        required
      ).status
    ).toBe(3);
  });
});

describe("public response content", () => {
  const origin = "https://nostrmash.com";
  const robots = `# Managed group
User-agent: *
Allow: /
User-agent: Google-Extended
Disallow: /
User-agent: *
Allow: /
Allow: /relays/health
Disallow: /relays/
Disallow: /api/
Disallow: /notes/
Disallow: /profiles/
Disallow: /search?
Sitemap: ${origin}/sitemap.xml
`;
  const urls = ["/", "/search", "/trending/notes", "/relays/health"].map(
    (path) => `<url><loc>${origin}${path}</loc></url>`
  );
  const sitemap = (entries) =>
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${entries.join("")}</urlset>`;

  it("validates the robots groups, crawl restrictions and canonical sitemap directive", () => {
    expect(() => validateRobots(robots, origin)).not.toThrow();
    expect(() => validateRobots(`${robots}User-agent: Googlebot\nDisallow: /\n`, origin)).toThrow(
      "disallows / for googlebot"
    );
    expect(() => validateRobots(robots.replace("Disallow: /search?", ""), origin)).toThrow(
      "missing the intended crawl restriction"
    );
    expect(() => validateRobots(robots.replace("Sitemap:", "# Sitemap:"), origin)).toThrow(
      "missing Sitemap directive"
    );
  });

  it("parses sitemap XML and requires canonical, unique URLs", async () => {
    await expect(validateSitemap(sitemap(urls), origin)).resolves.toBe(4);
    await expect(validateSitemap(sitemap(urls).replace("</url>", ""), origin)).rejects.toThrow();
    await expect(validateSitemap(sitemap(urls.slice(1)), origin)).rejects.toThrow(
      "missing canonical"
    );
    await expect(validateSitemap(sitemap([...urls, urls[0]]), origin)).rejects.toThrow("duplicate");
    await expect(
      validateSitemap(sitemap(urls).replace(origin, "https://other.example"), origin)
    ).rejects.toThrow("invalid or duplicate");
  });

  it("requires the anonymous trending notes response and allows an empty ranking", () => {
    expect(() => validateTrendingNotes({ window: "24h", notes: [] })).not.toThrow();
    expect(() =>
      validateTrendingNotes({ window: "24h", notes: [{ kind: 1, id: "a".repeat(64) }] })
    ).not.toThrow();
    expect(() =>
      validateTrendingNotes({ window: "24h", notes: [{ event_id: "a".repeat(64) }] })
    ).not.toThrow();
    expect(() => validateTrendingNotes({ window: "24h", notes: [], degraded: true })).toThrow(
      "degraded"
    );
    expect(() =>
      validateTrendingNotes({ window: "24h", notes: [{ kind: 6, id: "a".repeat(64) }] })
    ).toThrow("unexpected");
    expect(() => validateTrendingNotes({ error: "unavailable" })).toThrow("unexpected");
    expect(() => validateTrendingNotes({ window: "7d", notes: [] })).toThrow("unexpected");
  });
});

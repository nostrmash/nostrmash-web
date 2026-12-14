import { afterEach, expect, it, vi } from "vitest";
import { publicAddress } from "./public-https-node";
import { allowEdgeRateLimit } from "@/lib/api/edge-rate-limit";
import { clientIpFromRequest } from "@/lib/api/search-suggest-params";
import { privateRelayOrigin } from "@/lib/api/relay-origin";
import { admitsDocument, admitsMemorySearch } from "@/lib/caching/document-admission";
afterEach(() => vi.unstubAllEnvs());

it("accepts only public unicast egress addresses", () => {
  for (const address of [
    "127.0.0.1",
    "169.254.1.2",
    "100.64.1.2",
    "192.0.2.1",
    "198.18.1.1",
    "224.1.1.1",
    "::1",
    "fc00::1",
    "::ffff:127.0.0.1",
    "64:ff9b::1",
    "2002::1",
    "3fff::1",
    "2001:db8::1",
  ])
    expect(publicAddress(address), address).toBe(false);
  for (const address of ["1.1.1.1", "2606:4700:4700::1111"])
    expect(publicAddress(address)).toBe(true);
});
it("requires a configured private Relay Manager origin", () => {
  for (const origin of ["https://example.org", "http://127.0.0.1", "http://10.1.2.3/path"]) {
    vi.stubEnv("NOSTRMASH_RELAY_ORIGIN", origin);
    expect(() => privateRelayOrigin()).toThrow();
  }
  vi.stubEnv("NOSTRMASH_RELAY_ORIGIN", "http://10.1.2.3:8080");
  expect(privateRelayOrigin().port).toBe("8080");
});
it("ignores untrusted proxy headers and enforces the local budget", async () => {
  vi.stubEnv("NOSTRMASH_STANDALONE", "1");
  const token = "test".repeat(12);
  vi.stubEnv("NOSTRMASH_PROXY_TOKEN", token);
  const headers = new Headers({ "cf-connecting-ip": "8.8.8.8", "x-nm-client-ip": "1.1.1.1" });
  expect(clientIpFromRequest(headers)).toBe("unknown");
  headers.set("x-nm-proxy-token", token);
  expect(clientIpFromRequest(headers)).toBe("1.1.1.1");
  for (let i = 0; i < 120; i++) expect(await allowEdgeRateLimit("fixture")).toBe(true);
  expect(await allowEdgeRateLimit("fixture")).toBe(false);
});
it("bypasses arbitrary router and query variants including duplicate preferences", () => {
  const base = "https://example.test/";
  for (const query of [
    "?utm_source=x",
    "?lang=en&lang=de",
    "?viewer=alice",
    "?_rsc=x",
    "?__nm_no30d=1",
  ]) {
    const req = new Request(base + query);
    expect(admitsDocument(req, new URL(req.url))).toBe(false);
  }
  const normalized = new Request(base + "?window=7d&lang=en");
  expect(admitsDocument(normalized, new URL(normalized.url))).toBe(true);
});

it("admits only a short anonymous first-page HTML search to memory", () => {
  const request = new Request("https://example.test/search?q=bitcoin");
  expect(admitsDocument(request, new URL(request.url))).toBe(false);
  expect(admitsMemorySearch(request, new URL(request.url))).toBe(true);
  for (const header of [
    "cookie",
    "authorization",
    "rsc",
    "next-url",
    "next-router-prefetch",
    "next-router-state-tree",
  ]) {
    expect(
      admitsMemorySearch(new Request(request, { headers: { [header]: "1" } }), new URL(request.url))
    ).toBe(false);
  }
  for (const tail of ["&cursor=a", "&q=two", "&viewer=a", "a".repeat(80)]) {
    const url = new URL(request.url + tail);
    expect(admitsMemorySearch(new Request(url), url)).toBe(false);
  }
});

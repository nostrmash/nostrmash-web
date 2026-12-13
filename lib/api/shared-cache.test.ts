import { z } from "zod";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IncrementalCache } from "next/dist/server/lib/incremental-cache";
import { fetchApiJson } from "./http";
import { __resetLkgMemoryForTests, storeLastKnownGood } from "./last-known-good";

const fixtures = vi.hoisted(() => ({ ip: "", put: vi.fn(), get: vi.fn() }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "cf-connecting-ip": fixtures.ip }),
}));
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => ({ env: { NEXT_INC_CACHE_R2_BUCKET: fixtures } }),
}));
const path = "/api/v1/discovery/home";
afterEach(() => {
  __resetLkgMemoryForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("anonymous public API cache", () => {
  it("demonstrates fragmentation with the installed Next.js key implementation", async () => {
    const generate = (headers: Record<string, string>) =>
      IncrementalCache.prototype.generateCacheKey.call(
        Object.create(IncrementalCache.prototype),
        path,
        { headers, method: "GET" }
      );
    const baseline = await generate({});
    for (const header of [
      "X-Request-Id",
      "CF-Connecting-IP",
      "X-Forwarded-For",
      "X-NostrMash-Visitor-IP",
    ]) {
      expect(await generate({ [header]: "one" })).not.toBe(await generate({ [header]: "two" }));
    }
    expect(await generate({})).toBe(baseline);
  });
  it("reuses one payload across visitors and sends the current visitor on the next miss", async () => {
    const upstream = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ rank: 1 }));
    vi.stubGlobal("fetch", upstream);
    fixtures.ip = "8.8.8.8";
    const fetchRanking = () =>
      fetchApiJson(path, { cacheClass: "shortTtl", query: { window: "7d" } });
    await fetchRanking();
    fixtures.ip = "1.1.1.1";
    await fetchRanking();
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(fixtures.put).toHaveBeenCalledTimes(1);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    await fetchRanking();
    const [first, second] = upstream.mock.calls.map(([, init]) => new Headers(init.headers));
    expect(first?.get("cf-connecting-ip")).toBe("8.8.8.8");
    expect(second?.get("cf-connecting-ip")).toBe("1.1.1.1");
    expect(first?.get("x-request-id")).not.toBe(second?.get("x-request-id"));
  });
  it.each([
    { viewer: "alice" },
    { offset: 100 },
    { cursor: "abc" },
    { lang: "unsupported" },
    { noise: 42 },
  ])("bypasses shared storage for %j", async (query) => {
    const upstream = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", upstream);
    for (let i = 0; i < 2; i++) await fetchApiJson(path, { cacheClass: "shortTtl", query });
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(fixtures.put).not.toHaveBeenCalled();
  });
  it.each([
    ["cache-control", "private"],
    ["cache-control", "no-store"],
    ["vary", "cookie"],
    ["set-cookie", "variant=x"],
  ])("respects upstream %s=%s", async (name, value) => {
    const upstream = vi.fn(async () => Response.json({ ok: true }, { headers: { [name]: value } }));
    vi.stubGlobal("fetch", upstream);
    for (let i = 0; i < 2; i++) await fetchApiJson(path, { cacheClass: "shortTtl" });
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(fixtures.put).not.toHaveBeenCalled();
  });
  it("keeps raw data for each caller's schema and respects the upstream freshness limit", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const upstream = vi.fn(async () =>
      Response.json(
        { rank: 1, title: "fixture" },
        { headers: { "cache-control": "max-age=5", age: "2" } }
      )
    );
    vi.stubGlobal("fetch", upstream);
    const opts = { cacheClass: "shortTtl" as const };
    expect(await fetchApiJson(path, { ...opts, schema: z.object({ rank: z.number() }) })).toEqual({
      rank: 1,
    });
    expect(await fetchApiJson(path, { ...opts, schema: z.object({ title: z.string() }) })).toEqual({
      title: "fixture",
    });
    expect(upstream).toHaveBeenCalledOnce();
    now += 3000;
    await fetchApiJson(path, opts);
    expect(upstream).toHaveBeenCalledTimes(2);
  });
  it("never shares transport or authentication overrides", async () => {
    const upstream = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", upstream);
    for (let i = 0; i < 2; i++)
      await fetchApiJson(path, {
        cacheClass: "shortTtl",
        init: { headers: new Headers({ authorization: "test" }) },
      });
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(fixtures.put).not.toHaveBeenCalled();
  });
  it("refreshes durable data despite constant traffic; retries a failed write", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    fixtures.put.mockRejectedValueOnce(new Error("offline"));
    for (let i = 0; i < 8; i++) {
      await storeLastKnownGood("lkg:test", { i });
      now += 60_000;
    }
    expect(fixtures.put).toHaveBeenCalledTimes(3);
    expect(JSON.parse(fixtures.put.mock.calls.at(-1)![1]).payload).toEqual({ i: 6 });
  });
});

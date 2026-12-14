import { afterEach, expect, it, vi } from "vitest";
import { mediaCacheKey, withMediaBudget } from "./miss-budget";

afterEach(() => vi.unstubAllEnvs());

it("coalesces identical standalone misses and preserves distinct range bodies", async () => {
  vi.stubEnv("NOSTRMASH_STANDALONE", "1");
  const url = new URL("https://example.test/video-frame");
  const key = mediaCacheKey(url, new URL("https://cdn.example/video"));
  const request = new Request(url);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const get = vi.fn(async () => {
    await gate;
    return new Response("whole");
  });
  const pair = [withMediaBudget(request, key, get), withMediaBudget(request, key, get)];
  const other = withMediaBudget(
    new Request(request, { headers: { range: "bytes=0-1" } }),
    key,
    async () => new Response("wh", { status: 206 })
  );
  expect((await other).status).toBe(206);
  release();
  expect(await Promise.all(pair.map(async (result) => (await result).text()))).toEqual([
    "whole",
    "whole",
  ]);
  expect(get).toHaveBeenCalledOnce();
});

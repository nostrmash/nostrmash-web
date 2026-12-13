import { expect, it, vi } from "vitest";
import { createResponseCache } from "./memory-response-cache";

it("bounds response count, bytes and age and returns independent readable bodies", async () => {
  const cache = createResponseCache(2, 8, () => 1);
  const a = new Request("https://example.test/a");
  const b = new Request("https://example.test/b");
  const c = new Request("https://example.test/c");
  const now = vi.spyOn(Date, "now").mockReturnValue(1000);
  try {
    await cache.put(a, new Response("aaa"));
    expect(await (await cache.match(a))?.text()).toBe("aaa");
    expect(await (await cache.match(a))?.text()).toBe("aaa");
    await cache.put(b, new Response("bb"));
    await cache.put(c, new Response("c"));
    expect(await cache.match(a)).toBeUndefined();
    await cache.put(a, new Response("aaaaaaaa"));
    expect(await cache.match(b)).toBeUndefined();
    expect(await cache.match(c)).toBeUndefined();
    now.mockReturnValue(2000);
    expect(await cache.match(a)).toBeUndefined();
  } finally {
    now.mockRestore();
  }
});

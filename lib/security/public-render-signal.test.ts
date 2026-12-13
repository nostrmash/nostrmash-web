import { AsyncLocalStorage } from "node:async_hooks";
import { expect, it, vi } from "vitest";
import { fetchApiJson } from "@/lib/api/http";
import { PUBLIC_RENDER_SIGNAL } from "./public-render-signal";

it("cancels the disconnected render's fetch without cancelling another render", async () => {
  const renders = new AsyncLocalStorage<AbortSignal>();
  vi.stubGlobal(PUBLIC_RENDER_SIGNAL, () => renders.getStore());
  const client = new AbortController();
  const other = new AbortController();
  const seen = new Map<string, AbortSignal>();
  let ready!: () => void;
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  let finish!: () => void;
  const fetcher = vi.fn(
    (url: string, init: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        const signal = init.signal!;
        const path = new URL(url).pathname;
        seen.set(path, signal);
        if (path === "/b") finish = () => resolve(Response.json({ complete: true }));
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        if (seen.size === 2) ready();
      })
  );
  try {
    const rejected = renders.run(client.signal, () => fetchApiJson("/a", { fetcher }));
    const fulfilled = renders.run(other.signal, () => fetchApiJson("/b", { fetcher }));
    const outcome = expect(rejected).rejects.toMatchObject({ name: "AbortError" });
    await started;
    client.abort();
    await outcome;
    expect(seen.get("/b")?.aborted).toBe(false);
    finish();
    await expect(fulfilled).resolves.toEqual({ complete: true });
    expect(fetcher).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
  }
});

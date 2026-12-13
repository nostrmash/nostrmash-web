import { afterEach, describe, expect, it, vi } from "vitest";

import { getPopularRelays } from "@/lib/api/endpoints/relays";
import { __resetLkgMemoryForTests } from "@/lib/api/last-known-good";

vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
}));

describe("Popular Relays by scope", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    __resetLkgMemoryForTests();
  });

  it("keeps concurrent requests and last-known-good payloads separate by scope", async () => {
    let finishPublic!: (response: Response) => void;
    const slowPublic = new Promise<Response>((resolve) => {
      finishPublic = resolve;
    });
    let offline = false;
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (offline) throw new Error("offline");
      const scope = new URL(url).searchParams.get("scope");
      if (scope === "public") return slowPublic;
      return Response.json({ scope, relays: [], total: 0, limit: 100 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const earlier = getPopularRelays("shortTtl", { limit: 100, scope: "public" });
    const selected = await getPopularRelays("shortTtl", { limit: 100, scope: "dm_inbox" });
    expect(selected).toMatchObject({ scope: "dm_inbox", total: 0 });
    finishPublic(Response.json({ scope: "public", relays: [], total: 0, limit: 100 }));
    await expect(earlier).resolves.toMatchObject({ scope: "public" });

    offline = true;
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    await expect(getPopularRelays("shortTtl", { limit: 100, scope: "dm_inbox" })).resolves.toEqual(
      selected
    );
    expect(fetchMock.mock.calls.map(([url]) => new URL(url).searchParams.get("scope"))).toEqual(
      expect.arrayContaining(["public", "dm_inbox"])
    );
  });

  it("detects an old backend or an unexpected scope", async () => {
    const fetchMock = vi.fn();
    fetchMock.mockResolvedValueOnce(Response.json({ relays: [], total: 0, limit: 100 }));
    fetchMock.mockResolvedValueOnce(
      Response.json({ scope: "public_inbox", relays: [], total: 0, limit: 100 })
    );
    vi.stubGlobal("fetch", fetchMock);
    for (const scope of ["public", "public_outbox"] as const) {
      await expect(getPopularRelays("requestTime", { limit: 100, scope })).rejects.toThrow(
        "adoption snapshot is unavailable"
      );
    }
  });
});

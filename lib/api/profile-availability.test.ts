import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GET } from "@/app/api/relay-manager/[operation]/route";
import { hexToNpub } from "@/lib/nostr/nip19";
import { fetchProfilesByPubkey, hydrateProfiles } from "./profile-hydration";

const key = "54".repeat(32);
const npub = hexToNpub(key)!;
const exact = "/api/v1/profiles/" + key;

function upstream(temporary: boolean) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (init?.method === "POST") return Response.json({ profiles: [] });
    calls.push(url.pathname + url.search);
    const unavailable = temporary && url.searchParams.get("lookup_status") === "explicit";
    return Response.json(
      { error: { code: unavailable ? "lookup_unavailable" : "not_found" } },
      { status: unavailable ? 503 : 404, headers: { "cache-control": "no-store" } }
    );
  });
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("optional exact profile reads", () => {
  it("does not retry a busy hex lookup under its npub alias or drop the supplied profile", async () => {
    const calls = upstream(true);
    const sparse = { pubkey: "", npub, name: "Example" };
    expect(await hydrateProfiles([sparse])).toEqual([sparse]);
    expect(calls).toEqual([exact + "?lookup_status=explicit"]);
  });

  it("keeps the existing alternate lookup on a real missing response", async () => {
    const calls = upstream(false);
    await hydrateProfiles([{ pubkey: "", npub }]);
    expect(calls).toEqual([
      exact + "?lookup_status=explicit",
      "/api/v1/profiles/" + npub + "?lookup_status=explicit",
    ]);
  });

  it("does not remember an unavailable batch omission as absent", async () => {
    const calls = upstream(true);
    expect(await fetchProfilesByPubkey([key, key])).toEqual({});
    expect(await fetchProfilesByPubkey([key])).toEqual({});
    expect(calls).toEqual([exact + "?lookup_status=explicit", exact + "?lookup_status=explicit"]);
  });

  it.each([
    [true, 503, "lookup_unavailable"],
    [false, 404, "not_found"],
  ] as const)(
    "reports temporary=%s without caching or forwarding other parameters",
    async (temporary, status, code) => {
      const calls = upstream(temporary);
      const response = await GET(
        new NextRequest(
          "https://nostrmash.example/api/relay-manager/profile?pubkey=" +
            key +
            "&lookup_status=other"
        ),
        { params: Promise.resolve({ operation: "profile" }) }
      );
      expect(response.status).toBe(status);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ error: { code } });
      expect(calls).toEqual([exact + "?lookup_status=explicit"]);
    }
  );
});

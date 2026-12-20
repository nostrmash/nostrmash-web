import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchApiJson } from "@/lib/api/http";
import {
  __resetLkgMemoryForTests,
  buildLkgKey,
  storeLastKnownGood,
} from "@/lib/api/last-known-good";
import { normalizeEventRecord, normalizeProfile, normalizeProfiles } from "@/lib/api/normalize";
import { parseEntityWithIdentity } from "@/lib/api/schemas/parse";
import { profileSchema } from "@/lib/api/schemas/core";

const HEX_ID = "a".repeat(64);
const HEX_PUBKEY = "b".repeat(64);

describe("trusted identity evidence", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("drops a profile whose pubkey is not a hex identity", () => {
    expect(normalizeProfile({ pubkey: "not-a-key", display_name: "Mallory" })).toBeNull();
  });

  it("does not promote a malformed relationship pubkey into a profile list", () => {
    expect(
      normalizeProfiles([
        { pubkey: HEX_PUBKEY, display_name: "Ada" },
        { pubkey: "npub1nothex", display_name: "Forged" },
      ])
    ).toEqual([expect.objectContaining({ pubkey: HEX_PUBKEY, display_name: "Ada" })]);
  });

  it("keeps a readable note but strips a malformed author identity", () => {
    const event = normalizeEventRecord({
      id: HEX_ID,
      pubkey: "author-not-hex",
      content: "hello",
      kind: 1,
    });
    expect(event?.id).toBe(HEX_ID);
    expect(event?.pubkey).toBeUndefined();
  });

  it("fails closed when a required pubkey is present but malformed", () => {
    expect(
      parseEntityWithIdentity(profileSchema, { pubkey: "short" }, "profile", {
        requirePubkey: true,
        strictHexPubkey: true,
      })
    ).toBeNull();
  });
});

describe("unavailable, malformed, empty, and stale API responses", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    __resetLkgMemoryForTests();
  });

  it("treats a genuine empty list as empty rather than unavailable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ notes: [] }))
    );
    await expect(
      fetchApiJson<{ notes: unknown[] }>("/api/v1/discovery/notes/trending", {
        cacheClass: "requestTime",
      })
    ).resolves.toEqual({ notes: [] });
  });

  it("does not treat an unavailable upstream as an empty list", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("nope", { status: 503 }))
    );
    await expect(
      fetchApiJson("/api/v1/discovery/notes/trending", { cacheClass: "requestTime" })
    ).rejects.toMatchObject({ status: 503 });
  });

  it("rejects a malformed JSON body instead of inventing an empty payload", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("{not-json", {
            status: 200,
            headers: { "content-type": "application/json" },
          })
      )
    );
    await expect(
      fetchApiJson("/api/v1/discovery/notes/trending", { cacheClass: "requestTime" })
    ).rejects.toThrow();
  });

  it("serves last-known-good data as stale after a later upstream failure", async () => {
    const path = "/api/v1/discovery/home";
    await storeLastKnownGood(buildLkgKey(path, new URLSearchParams()), {
      notes: [{ id: HEX_ID }],
    });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("down", { status: 503 }))
    );

    await expect(
      fetchApiJson<{ notes: Array<{ id: string }> }>(path, { cacheClass: "shortTtl" })
    ).resolves.toEqual({ notes: [{ id: HEX_ID }] });
  });

  it("does not keep a partial malformed identity payload as a current profile", () => {
    expect(normalizeProfile({ display_name: "No identity" })).toBeNull();
    expect(normalizeProfile({ pubkey: "", display_name: "Blank" })).toBeNull();
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { SearchResults } from "@/components/search/search-results";
import { getSearch } from "@/lib/api/endpoints";
import { fetchProfilesByPubkey, hydrateProfiles } from "@/lib/api/profile-hydration";

vi.mock("@/lib/api/endpoints", async (original) => ({
  ...((await original()) as Record<string, unknown>),
  getSearch: vi.fn(),
}));
vi.mock("@/lib/api/profile-hydration", async (original) => ({
  ...((await original()) as Record<string, unknown>),
  fetchProfilesByPubkey: vi.fn(async () => ({})),
  hydrateProfiles: vi.fn(async (rows) => rows),
}));

describe("search result hydration", () => {
  const author = "a".repeat(64);
  const hidden = "b".repeat(64);
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getSearch).mockResolvedValue({
      notes: [
        { id: "1".repeat(64), pubkey: author, kind: 1, created_at: 10, content: "visible" },
        { id: "2".repeat(64), pubkey: hidden, kind: 1, created_at: 10, content: "" },
      ],
      profiles: [{ pubkey: author }],
      profile_suggestions: [{ pubkey: hidden }],
    });
  });
  it.each(["hashtags", "relays"] as const)("skips profile lookups on %s", async (tab) => {
    await SearchResults({ query: { q: "nostr", tab } });
    expect(fetchProfilesByPubkey).not.toHaveBeenCalled();
    expect(hydrateProfiles).not.toHaveBeenCalled();
  });
  it("hydrates authors only for visible notes", async () => {
    await SearchResults({ query: { q: "nostr", tab: "notes" } });
    expect(fetchProfilesByPubkey).toHaveBeenCalledWith([author], "shortTtl");
    expect(hydrateProfiles).not.toHaveBeenCalled();
  });
  it("hydrates matching profiles only on the profiles tab", async () => {
    await SearchResults({ query: { q: "nostr", tab: "profiles" } });
    expect(hydrateProfiles).toHaveBeenCalledTimes(1);
    expect(hydrateProfiles).toHaveBeenCalledWith([{ pubkey: author }], "shortTtl");
    expect(fetchProfilesByPubkey).not.toHaveBeenCalled();
  });
});

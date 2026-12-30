import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api/http", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...(actual as Record<string, unknown>),
    fetchApiJson: vi.fn(),
  };
});

vi.mock("@/lib/api/endpoints/notes", () => ({
  getNoteSummary: vi.fn(),
  getEventCounts: vi.fn(),
}));

vi.mock("@/lib/api/endpoints/profiles", () => ({
  getProfile: vi.fn(),
}));

import { fetchApiJson } from "@/lib/api/http";
import { ApiError } from "@/lib/api/errors";
import { getEventCounts, getNoteSummary } from "@/lib/api/endpoints/notes";
import { getProfile } from "@/lib/api/endpoints/profiles";
import { hexToNpub } from "@/lib/nostr/npub";
import { getSearch } from "@/lib/api/endpoints/search";

const mockedFetch = vi.mocked(fetchApiJson);
const mockedGetNoteSummary = vi.mocked(getNoteSummary);
const mockedGetProfile = vi.mocked(getProfile);

const noteId = "a".repeat(64);
const pubkey = "b".repeat(64);

describe("getSearch", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("returns notes-tab results and falls back to direct event lookup", async () => {
    mockedFetch.mockResolvedValueOnce({
      notes: [],
      offset: 0,
      total: 0,
    });
    mockedGetNoteSummary.mockResolvedValueOnce({
      note: {
        id: noteId,
        pubkey,
        kind: 1,
        created_at: 1_700_000_000,
        content: "direct hit",
      },
      counts: {},
      summary: {},
    });

    const result = await getSearch({ q: noteId, tab: "notes", limit: 20, offset: 0 });

    expect(result.notes).toHaveLength(1);
    expect(result.notes?.[0]?.id).toBe(noteId);
    expect(result.profiles).toEqual([]);
    expect(mockedGetNoteSummary).toHaveBeenCalledWith(noteId, "shortTtl", {
      explicitLookupStatus: true,
    });
  });

  it("passes the cursor to the notes search request and surfaces next_cursor", async () => {
    mockedFetch.mockResolvedValueOnce({
      notes: [
        { id: noteId, pubkey, kind: 1, created_at: 1_700_000_000, content: "cursor page hit" },
      ],
      offset: 20,
      next_cursor: "cursor_page_3",
      total: 41,
    });

    const result = await getSearch({ q: "nostr", tab: "notes", limit: 1, cursor: "cursor_page_2" });

    const [, options] = mockedFetch.mock.calls[0]!;
    expect(options?.query).toMatchObject({
      q: "nostr",
      cursor: "cursor_page_2",
      offset: undefined,
    });
    expect(result.next_cursor).toBe("cursor_page_3");
    expect(result.surface_cursors?.notes).toBe("cursor_page_3");
  });

  it("passes the cursor to the profiles search request and surfaces next_cursor", async () => {
    mockedFetch.mockResolvedValueOnce({
      profiles: [{ pubkey, display_name: "Ada" }],
      offset: 20,
      next_cursor: "profile_cursor_2",
      total: 30,
    });

    const result = await getSearch({
      q: "ada",
      tab: "profiles",
      limit: 1,
      cursor: "profile_cursor_1",
    });

    const [, options] = mockedFetch.mock.calls[0]!;
    expect(options?.query).toMatchObject({
      q: "ada",
      cursor: "profile_cursor_1",
      offset: undefined,
    });
    expect(result.next_cursor).toBe("profile_cursor_2");
    expect(result.surface_cursors?.profiles).toBe("profile_cursor_2");
  });

  it("returns profiles-tab results and falls back to direct profile lookup", async () => {
    mockedFetch.mockResolvedValueOnce({
      profiles: [],
      offset: 0,
      total: 0,
    });
    mockedGetProfile.mockResolvedValueOnce({
      pubkey,
      display_name: "Ada",
    });

    const result = await getSearch({ q: pubkey, tab: "profiles", limit: 20, offset: 0 });

    expect(result.profiles).toHaveLength(1);
    expect(result.profiles?.[0]?.display_name).toBe("Ada");
    expect(result.notes).toEqual([]);
    expect(mockedGetProfile).toHaveBeenCalledWith(pubkey, "shortTtl", {
      explicitLookupStatus: true,
    });
  });

  it("merges all-tab surfaces and keeps partial failures as surface errors", async () => {
    // Bundle call (include=suggest) — no suggest payload, so code falls back to legacy fan-out.
    mockedFetch
      .mockResolvedValueOnce({
        notes: [{ id: noteId, pubkey, kind: 1, content: "from search", created_at: 1 }],
        profiles: [],
        total: 1,
      })
      .mockRejectedValueOnce(new Error("notes surface down"))
      .mockResolvedValueOnce({
        profiles: [{ pubkey, display_name: "Ada" }],
      })
      .mockResolvedValueOnce({
        profiles: [{ pubkey: "c".repeat(64), display_name: "Suggested" }],
        hashtags: [{ hashtag: "bitcoin" }],
        relays: ["wss://relay.example"],
      });

    const result = await getSearch({ q: "bitcoin", limit: 20 });

    expect(result.notes).toHaveLength(1);
    expect(result.profiles?.some((profile) => profile.display_name === "Ada")).toBe(true);
    expect(result.hashtags?.[0]?.hashtag).toBe("bitcoin");
    expect(result.relays).toContain("wss://relay.example");
    expect(result.surface_errors?.notes).toBe("Notes search failed.");
  });

  it.each([400, 429, 503])("does not fan out after an upstream %s", async (status) => {
    mockedFetch.mockRejectedValueOnce(new ApiError({ status, message: "Failed", path: "/search" }));
    const result = await getSearch({ q: "fixture", limit: 20 });
    expect(result.surface_errors?.search).toBe("Search failed.");
    expect(mockedFetch).toHaveBeenCalledOnce();
  });

  it("uses the search bundle when include=suggest data is present", async () => {
    mockedFetch.mockResolvedValueOnce({
      notes: [{ id: noteId, pubkey, kind: 1, content: "bundled", created_at: 1 }],
      profiles: [{ pubkey, display_name: "Ada" }],
      suggested_profiles: [{ pubkey: "c".repeat(64), display_name: "Suggested" }],
      suggested_hashtags: [{ hashtag: "bitcoin" }],
      include: ["suggest"],
      section_totals: { notes: 1, profiles: 1 },
      total: 1,
    });

    const result = await getSearch({ q: "bitcoin", limit: 20 });

    expect(result.notes).toHaveLength(1);
    expect(result.profiles?.some((profile) => profile.display_name === "Ada")).toBe(true);
    expect(result.hashtags?.[0]?.hashtag).toBe("bitcoin");
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(result.totals_source).toBe("api");
    expect(result.total).toBe(1);
    expect(result.section_totals?.notes).toBe(1);
    expect(
      result.profile_suggestions?.some((profile) => profile.display_name === "Suggested")
    ).toBe(true);
  });

  it("does not invent a corpus total or repeat profiles as suggestions", async () => {
    mockedFetch.mockResolvedValueOnce({
      notes: [{ id: noteId, pubkey, kind: 1, content: "bundled", created_at: 1 }],
      profiles: [{ pubkey, display_name: "Ada" }],
      suggested_profiles: [{ pubkey, display_name: "Ada" }],
      include: ["suggest"],
    });

    const result = await getSearch({ q: "bitcoin", limit: 20 });

    expect(result.total).toBeUndefined();
    expect(result.totals_source).toBe("page");
    expect(result.section_totals?.notes).toBe(1);
    expect(result.profile_suggestions).toEqual([]);
  });

  it("uses the exact bundle for both direct cards and defers counters until a card is displayed", async () => {
    mockedFetch.mockResolvedValueOnce({
      events: [{ id: noteId, pubkey, kind: 1, content: "exact", created_at: 1 }],
      profiles: [{ pubkey: noteId, display_name: "Exact profile" }],
      include: ["suggest"],
    });
    const result = await getSearch({ q: "nostr:" + noteId.toUpperCase(), limit: 20 });
    expect(result.direct_note).toMatchObject({ id: noteId });
    expect(result.direct_profile).toMatchObject({ pubkey: noteId, display_name: "Exact profile" });
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(getEventCounts).not.toHaveBeenCalled();
    expect(mockedGetNoteSummary).not.toHaveBeenCalled();
    expect(mockedGetProfile).not.toHaveBeenCalled();
  });

  it("finishes an exact miss without querying note or profile details", async () => {
    mockedFetch.mockResolvedValueOnce({ events: [], profiles: [], include: ["suggest"] });
    const result = await getSearch({ q: noteId });
    expect(result.direct_note).toBeUndefined();
    expect(result.direct_profile).toBeUndefined();
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(mockedGetProfile).not.toHaveBeenCalled();
    expect(mockedGetNoteSummary).not.toHaveBeenCalled();
    expect(getEventCounts).not.toHaveBeenCalled();
  });

  it("keeps partial legacy results without retrying an unavailable profile", async () => {
    mockedFetch
      .mockResolvedValueOnce({ notes: [] })
      .mockResolvedValueOnce({
        notes: [{ id: noteId, pubkey, kind: 1, content: "still useful", created_at: 1 }],
      })
      .mockResolvedValueOnce({ profiles: [] })
      .mockResolvedValueOnce({});
    mockedGetProfile.mockRejectedValueOnce(
      new ApiError({
        status: 503,
        code: "lookup_unavailable",
        message: "private diagnostic",
        path: "/profile",
      })
    );
    const result = await getSearch({ q: hexToNpub(pubkey)! });
    expect(mockedGetProfile).toHaveBeenCalledExactlyOnceWith(pubkey, "shortTtl", {
      explicitLookupStatus: true,
    });
    expect(result.notes?.[0]?.id).toBe(noteId);
    expect(result.surface_errors?.profiles).toBe("Profiles search failed.");
    expect(result.errors).not.toContain("private diagnostic");
  });

  it("distinguishes a legacy note timeout from a native profile miss", async () => {
    mockedFetch
      .mockResolvedValueOnce({ notes: [] })
      .mockResolvedValueOnce({ notes: [] })
      .mockResolvedValueOnce({ profiles: [] })
      .mockResolvedValueOnce({});
    mockedGetNoteSummary.mockRejectedValueOnce(new Error("request timed out"));
    mockedGetProfile.mockRejectedValueOnce(
      new ApiError({
        status: 404,
        code: "not_found",
        message: "Profile not found",
        path: "/profile",
      })
    );
    const result = await getSearch({ q: noteId });
    expect(result.surface_errors).toEqual({ notes: "Notes search failed." });
    expect(mockedGetProfile).toHaveBeenCalledTimes(1);
    expect(mockedGetNoteSummary).toHaveBeenCalledTimes(1);
  });

  it("does not reinsert the direct profile on an empty continuation page", async () => {
    mockedFetch.mockResolvedValueOnce({ profiles: [], offset: 1 });
    const result = await getSearch({ q: pubkey, tab: "profiles", cursor: "after-exact" });
    expect(result.profiles).toEqual([]);
    expect(mockedGetProfile).not.toHaveBeenCalled();
  });

  it("ignores section totals that only echo a full page", async () => {
    mockedFetch.mockResolvedValueOnce({
      notes: [{ id: noteId, pubkey, kind: 1, content: "bundled", created_at: 1 }],
      include: ["suggest"],
      section_totals: { notes: 1 },
    });

    const result = await getSearch({ q: "bitcoin", limit: 1 });

    expect(result.totals_source).toBe("page");
    expect(result.total).toBeUndefined();
    expect(result.section_totals?.notes).toBe(1);
  });

  it("does not fan out after the search bundle times out", async () => {
    mockedFetch.mockRejectedValueOnce(new Error("Search timed out"));

    const result = await getSearch({ q: "bitcoin", limit: 20 });

    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(result.surface_errors?.search).toBe("Search failed.");
    expect(result.notes).toEqual([]);
  });

  it("throws when every all-tab surface fails", async () => {
    mockedFetch.mockRejectedValue(new Error("upstream unavailable"));

    await expect(getSearch({ q: "bitcoin", limit: 10 })).rejects.toThrow(
      /All search surfaces failed|upstream unavailable/i
    );
  });
});

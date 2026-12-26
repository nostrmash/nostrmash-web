import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api/errors";
import { notePublicSectionError } from "@/lib/caching/note-section-error";

vi.mock("@/lib/caching/note-section-error", () => ({ notePublicSectionError: vi.fn() }));

vi.mock("react", async () => {
  const actual = await vi.importActual("react");
  return {
    ...(actual as object),
    cache: <T extends (...args: never[]) => unknown>(fn: T) => fn,
  };
});

vi.mock("@/lib/api/endpoints", () => ({
  getProfileSummary: vi.fn(),
  getProfile: vi.fn(),
  getAuthorEvents: vi.fn(),
  getAuthorReplies: vi.fn(),
  getAuthorReactions: vi.fn(),
  getAuthorZaps: vi.fn(),
  getUserLongForm: vi.fn(),
  getUserBookmarks: vi.fn(),
  getUserHighlights: vi.fn(),
  getUserMedia: vi.fn(),
  getUserLiveActivities: vi.fn(),
  getUserPins: vi.fn(),
  getUserMuteList: vi.fn(),
  getUserMutedBy: vi.fn(),
  getRelatedProfiles: vi.fn(),
}));

vi.mock("@/lib/api/profile-hydration", () => ({
  extractEventAuthorPubkeys: vi.fn(() => []),
  fetchEventsById: vi.fn(async () => ({})),
  fetchProfilesByPubkey: vi.fn(async () => ({})),
}));

import {
  getAuthorEvents,
  getAuthorReactions,
  getAuthorReplies,
  getAuthorZaps,
  getProfile,
  getProfileSummary,
  getRelatedProfiles,
  getUserBookmarks,
  getUserHighlights,
  getUserLiveActivities,
  getUserLongForm,
  getUserMedia,
  getUserMuteList,
  getUserMutedBy,
  getUserPins,
} from "@/lib/api/endpoints";
import { fetchEventsById } from "@/lib/api/profile-hydration";
import {
  getProfileSummaryCached,
  loadProfileActivityData,
  loadProfileFocalData,
  loadProfileDiscoveryData,
  loadProfilePageData,
} from "@/lib/profile/load-profile-page-data";

const mocked = {
  getProfileSummary: vi.mocked(getProfileSummary),
  getProfile: vi.mocked(getProfile),
  getAuthorEvents: vi.mocked(getAuthorEvents),
  getAuthorReplies: vi.mocked(getAuthorReplies),
  getAuthorReactions: vi.mocked(getAuthorReactions),
  getAuthorZaps: vi.mocked(getAuthorZaps),
  getUserLongForm: vi.mocked(getUserLongForm),
  getUserBookmarks: vi.mocked(getUserBookmarks),
  getUserHighlights: vi.mocked(getUserHighlights),
  getUserMedia: vi.mocked(getUserMedia),
  getUserLiveActivities: vi.mocked(getUserLiveActivities),
  getUserPins: vi.mocked(getUserPins),
  getUserMuteList: vi.mocked(getUserMuteList),
  getUserMutedBy: vi.mocked(getUserMutedBy),
  getRelatedProfiles: vi.mocked(getRelatedProfiles),
};

describe("loadProfilePageData", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocked.getAuthorEvents.mockResolvedValue({ events: [] });
    mocked.getAuthorReplies.mockResolvedValue({ replies: [] });
    mocked.getAuthorReactions.mockResolvedValue({ reactions: [] });
    mocked.getAuthorZaps.mockResolvedValue({ zaps: [] });
    mocked.getUserLongForm.mockResolvedValue({ articles: [] });
    mocked.getUserBookmarks.mockResolvedValue({ events: [] });
    mocked.getUserHighlights.mockResolvedValue({ highlights: [] });
    mocked.getUserMedia.mockResolvedValue({ events: [] });
    mocked.getUserLiveActivities.mockResolvedValue({ events: [] });
    mocked.getUserPins.mockResolvedValue({ items: [] });
    mocked.getUserMuteList.mockResolvedValue({ profiles: [] });
    mocked.getUserMutedBy.mockResolvedValue({ profiles: [] });
    mocked.getRelatedProfiles.mockResolvedValue({ related_profiles: [] });
  });

  it("uses the same compact summary for metadata and every tab", async () => {
    const key = "a".repeat(64);
    await getProfileSummaryCached(key);
    expect(mocked.getProfileSummary).toHaveBeenCalledWith(key, "shortTtl", {
      includeRecentNotes: false,
      includeDisplay: true,
      includeReportCount: true,
      includeRisingProfiles: false,
      explicitLookupStatus: true,
    });
  });

  it("skips the metadata lookup when the summary's relay lookup is unavailable", async () => {
    const pubkey = "a".repeat(64);
    const unavailable = new ApiError({
      status: 503,
      code: "lookup_unavailable",
      path: `/api/v1/users/${pubkey}/summary`,
      message: "",
    });
    mocked.getProfileSummary.mockRejectedValueOnce(unavailable);

    const data = await loadProfileFocalData(pubkey);

    expect(data.lookupUnavailable).toBe(true);
    expect(data.notFound).toBe(false);
    expect(mocked.getProfile).not.toHaveBeenCalled();
    expect(notePublicSectionError).toHaveBeenCalledExactlyOnceWith("section_panel", unavailable);
  });

  it("keeps a profile retryable if the alternate lookup is unavailable after a summary miss", async () => {
    const pubkey = "b".repeat(64);
    mocked.getProfileSummary.mockRejectedValueOnce(
      new ApiError({ status: 404, code: "not_found", path: "", message: "" })
    );
    mocked.getProfile.mockRejectedValueOnce(
      new ApiError({ status: 503, code: "lookup_unavailable", path: "", message: "" })
    );

    const data = await loadProfileFocalData(pubkey);

    expect(mocked.getProfile).toHaveBeenCalledExactlyOnceWith(pubkey, "shortTtl", {
      explicitLookupStatus: true,
    });
    expect(data.notFound).toBe(false);
    expect(data.lookupUnavailable).toBe(true);
  });

  it("loads the default notes feed and related profiles without an extra summary", async () => {
    const pubkey = "e".repeat(64);
    mocked.getProfileSummary.mockResolvedValue({
      pubkey,
      profile: {
        pubkey,
        display_name: "Ada",
        picture: "https://example.com/a.png",
      },
      related_discovery: {
        related_profiles: [{ pubkey: "f".repeat(64), display_name: "Related" }],
      },
    });
    mocked.getAuthorEvents.mockResolvedValue({
      next_cursor: "page-two",
      events: [
        {
          id: "1".repeat(64),
          pubkey,
          kind: 1,
          content: "note one",
          created_at: 1_700_000_000,
        },
      ],
    });

    const data = await loadProfilePageData(pubkey, {});

    expect(data.errorMessage).toBe("");
    expect(data.profile?.display_name).toBe("Ada");
    expect(data.notes).toHaveLength(1);
    expect(data.activeNextCursor).toBe("page-two");
    expect(mocked.getProfileSummary).toHaveBeenCalledTimes(1);
    expect(data.relatedProfiles).toHaveLength(1);
    expect(mocked.getProfile).not.toHaveBeenCalled();
    // kind=1 keeps reposts/reactions/long-form from consuming the notes budget.
    expect(mocked.getAuthorEvents).toHaveBeenCalledWith(
      expect.any(String),
      "shortTtl",
      expect.objectContaining({ kind: 1 })
    );
  });

  it("reads summary previews only when the first-page feed fails", async () => {
    const key = "a".repeat(64);
    const focal = {
      lookupKey: key,
      profile: { pubkey: key },
      profileRoute: "/profiles/" + key,
      summaryRecord: null,
    };
    mocked.getAuthorEvents.mockRejectedValueOnce(new Error("unavailable"));
    mocked.getProfileSummary.mockResolvedValueOnce({
      recent_note_previews: [{ id: "b".repeat(64), pubkey: key, kind: 1, content: "fallback" }],
    });
    const result = await loadProfileActivityData(focal, {}, { focused: true });
    expect(result.notes.map((note) => note.content)).toEqual(["fallback"]);
    expect(mocked.getProfileSummary).toHaveBeenCalledExactlyOnceWith(key, "shortTtl", {
      includeRisingProfiles: false,
    });
  });

  it("only requests cursors for the rendered tab in a focused profile", async () => {
    const key = "b".repeat(64);
    await loadProfileActivityData(
      {
        lookupKey: key,
        profile: { pubkey: key },
        profileRoute: "/profiles/" + key,
        summaryRecord: {},
      },
      { tab: "notes", replies_cursor: "other", reactions_cursor: "other" },
      { focused: true }
    );
    expect(mocked.getAuthorReplies).not.toHaveBeenCalled();
    expect(mocked.getAuthorReactions).not.toHaveBeenCalled();
  });

  it.each([undefined, "older"])(
    "keeps an empty successful notes feed empty at cursor %s",
    async (cursor) => {
      const key = "a".repeat(64);
      const focal = {
        lookupKey: key,
        profile: { pubkey: key },
        profileRoute: "/profiles/" + key,
        summaryRecord: { recent_note_previews: [{ id: "b".repeat(64), pubkey: key, kind: 1 }] },
      };
      const result = await loadProfileActivityData(
        focal,
        { notes_cursor: cursor },
        { focused: true }
      );
      expect(result.notes).toEqual([]);
      expect(result.activeNextCursor).toBeUndefined();
      if (cursor) {
        mocked.getAuthorEvents.mockRejectedValueOnce(new Error("cursor unavailable"));
        const failed = await loadProfileActivityData(
          focal,
          { notes_cursor: cursor },
          { focused: true }
        );
        expect(failed.notes).toEqual([]);
        expect(failed.activeTabError).toBeTruthy();
      }
      expect(mocked.getProfileSummary).not.toHaveBeenCalled();
    }
  );

  it("loads only the requested tab when fetching another activity page", async () => {
    const pubkey = "a".repeat(64);
    mocked.getAuthorReplies.mockResolvedValue({
      replies: [{ id: "1".repeat(64), pubkey, kind: 1, content: "a reply" }],
      next_cursor: "cursor-3",
    });

    const data = await loadProfileActivityData(
      {
        lookupKey: pubkey,
        profile: { pubkey },
        profileRoute: `/profiles/${pubkey}`,
        summaryRecord: null,
      },
      { activity: "replies", replies_cursor: "cursor-2" },
      { focused: true }
    );

    expect(mocked.getAuthorEvents).not.toHaveBeenCalled();
    expect(mocked.getAuthorReactions).not.toHaveBeenCalled();
    expect(mocked.getAuthorReplies).toHaveBeenCalledWith(pubkey, "shortTtl", {
      cursor: "cursor-2",
    });
    expect(data.activityTab).toBe("replies");
    expect(data.replies).toHaveLength(1);
    expect(data.activeNextCursor).toBe("cursor-3");
  });

  it("skips the hidden notes feed when rendering a graph tab", async () => {
    const pubkey = "a".repeat(64);
    const data = await loadProfileActivityData(
      {
        lookupKey: pubkey,
        profile: { pubkey },
        profileRoute: `/profiles/${pubkey}`,
        summaryRecord: null,
      },
      { tab: "graph" },
      { focused: true }
    );
    expect(data.selectedTab).toBe("graph");
    expect(mocked.getAuthorEvents).not.toHaveBeenCalled();
  });

  it("treats a missing media route as an empty tab", async () => {
    const pubkey = "a".repeat(64);
    mocked.getUserMedia.mockRejectedValue(new Error("API 404: not found"));

    const data = await loadProfileActivityData(
      {
        lookupKey: pubkey,
        profile: { pubkey },
        profileRoute: `/profiles/${pubkey}`,
        summaryRecord: null,
      },
      { activity: "media" },
      { focused: true }
    );

    expect(data.activityTab).toBe("media");
    expect(data.mediaEvents).toEqual([]);
    expect(data.activeTabError).toBeNull();
    expect(data.errorMessage).toBe("");
  });

  it("captures summary failures as a user-facing error message", async () => {
    mocked.getProfileSummary.mockRejectedValue(new Error("API 500: summary failed"));

    const data = await loadProfilePageData("npub1example", {});

    expect(data.profile).toBeNull();
    expect(data.notFound).toBe(false);
    expect(data.errorMessage).toMatch(/Failed to load profile summary|summary failed/i);
  });

  it("honors summary Retry-After without an exact profile fallback", async () => {
    vi.mocked(getProfileSummary).mockRejectedValueOnce(
      new ApiError({ status: 429, path: "", message: "", retryAfter: "12" })
    );
    const data = await loadProfileFocalData("a".repeat(64));
    expect(data.lookupUnavailable).toBe(true);
    expect(data.notFound).toBe(false);
    expect(data.errorMessage).toContain("12 seconds");
    expect(getProfile).not.toHaveBeenCalled();
  });

  it("skips the exact lookup only for the completed profile evidence", async () => {
    vi.mocked(getProfileSummary).mockRejectedValueOnce(
      new ApiError({
        status: 404,
        code: "not_found",
        lookupEvidence: "completed-profile",
        path: "",
        message: "API 404: profile not found",
      })
    );
    const data = await loadProfileFocalData("a".repeat(64));
    expect(data.notFound).toBe(true);
    expect(getProfile).not.toHaveBeenCalled();
  });

  it("flags notFound when the summary 404s and enrichment finds nothing", async () => {
    mocked.getProfileSummary.mockRejectedValue(new Error("API 404: not found"));
    mocked.getProfile.mockRejectedValue(new Error("API 404: not found"));

    const data = await loadProfilePageData("a".repeat(64), {});

    expect(data.notFound).toBe(true);
    expect(data.profile).toBeNull();
    // A 404 is a verdict, not a failure: no error banner copy.
    expect(data.errorMessage).toBe("");
  });

  it("does not flag notFound when enrichment still knows the profile", async () => {
    const pubkey = "b".repeat(64);
    mocked.getProfileSummary.mockRejectedValue(new Error("API 404: not found"));
    mocked.getProfile.mockResolvedValue({ pubkey, name: "ghost" });

    const data = await loadProfilePageData(pubkey, {});

    expect(data.notFound).toBe(false);
    expect(data.profile?.name).toBe("ghost");
    expect(data.errorMessage).toMatch(/summary is not available yet/i);
  });

  describe("related profiles source", () => {
    it("defers an off-screen fallback until requested and keeps the selected tab", async () => {
      const input = {
        lookupKey: "a".repeat(64),
        profileRoute: "/profiles/example",
        summaryRecord: null,
      };
      const options = { deferUnrequestedFallback: true };
      const initial = await loadProfileDiscoveryData(input, { tab: "replies" }, options);
      expect(initial.relatedFallbackHref).toBe(
        "/profiles/example?tab=replies&related=1#related-profiles"
      );
      expect(mocked.getRelatedProfiles).not.toHaveBeenCalled();
      const requested = await loadProfileDiscoveryData(input, { related: "1" }, options);
      expect(requested.relatedFallbackHref).toBeUndefined();
      expect(mocked.getRelatedProfiles).toHaveBeenCalledTimes(1);
    });

    const pubkey = "c".repeat(64);

    beforeEach(() => {
      mocked.getProfileSummary.mockResolvedValue({
        pubkey,
        profile: { pubkey, display_name: "Subject" },
        related_discovery: { related_profiles: [] },
      });
    });

    it.each([
      [false, [], 0],
      [true, [], 1],
      [false, undefined, 1],
      [false, [{}], 1],
    ] as const)(
      "checks related coverage for partial=%s and related=%j",
      async (partial, related, calls) => {
        const data = await loadProfileDiscoveryData(
          {
            lookupKey: pubkey,
            profileRoute: "/profiles/" + pubkey,
            summaryRecord: { partial, related_discovery: { related_profiles: related } },
          },
          {}
        );
        expect(mocked.getRelatedProfiles).toHaveBeenCalledTimes(calls);
        expect(data.relatedSource).toBe(calls ? "related" : "summary");
      }
    );

    it("shows the requested continuation when the summary has first-page results", async () => {
      const next = { pubkey: "e".repeat(64) };
      mocked.getRelatedProfiles.mockResolvedValue({ related_profiles: [next] });
      const data = await loadProfileDiscoveryData(
        {
          lookupKey: pubkey,
          profileRoute: "/profiles/" + pubkey,
          summaryRecord: {
            partial: false,
            related_discovery: { related_profiles: [{ pubkey: "d".repeat(64) }] },
          },
        },
        { related_profiles_cursor: "page2" }
      );
      expect(mocked.getRelatedProfiles).toHaveBeenCalledWith(pubkey, "shortTtl", {
        cursor: "page2",
      });
      expect(data.relatedProfiles).toEqual([next]);
    });

    it("reports the summary as the source and keeps adjacency reasons", async () => {
      mocked.getProfileSummary.mockResolvedValue({
        pubkey,
        profile: { pubkey, display_name: "Subject" },
        related_discovery: {
          related_profiles: [
            {
              pubkey: "d".repeat(64),
              display_name: "Neighbor",
              reasons: ["interaction_adjacency"],
              interaction_adjacency: 13,
            },
          ],
        },
      });

      const data = await loadProfilePageData(pubkey, {});

      expect(data.relatedSource).toBe("summary");
      expect(data.relatedDegradedReason).toBeUndefined();
      expect(data.relatedProfiles[0]).toMatchObject({ interaction_adjacency: 13 });
      expect(mocked.getRelatedProfiles).not.toHaveBeenCalled();
    });

    it("labels a degraded related payload as a trending fallback", async () => {
      mocked.getRelatedProfiles.mockResolvedValue({
        related_profiles: [{ pubkey: "e".repeat(64), display_name: "Trendy" }],
        degraded: true,
        degraded_reason: "related_profiles_unavailable",
      });

      const data = await loadProfilePageData(pubkey, {});

      expect(data.relatedSource).toBe("trending-fallback");
      expect(data.relatedDegradedReason).toBe("related_profiles_unavailable");
      expect(data.relatedProfiles).toHaveLength(1);
    });

    it("uses the related endpoint when it is healthy and drops the subject itself", async () => {
      mocked.getRelatedProfiles.mockResolvedValue({
        related_profiles: [
          { pubkey, display_name: "Subject (self)" },
          { pubkey: "f".repeat(64), display_name: "Other" },
        ],
      });

      const data = await loadProfilePageData(pubkey, {});

      expect(data.relatedSource).toBe("related");
      expect(data.relatedProfiles.map((entry) => entry.pubkey)).toEqual(["f".repeat(64)]);
    });
  });
});

it("reuses embedded targets while completing abbreviated or absent profile reaction targets", async () => {
  vi.clearAllMocks();
  const pubkey = "b".repeat(64),
    completeId = "a".repeat(64),
    partialId = "c".repeat(64),
    missingId = "d".repeat(64);
  const event = {
    id: completeId,
    pubkey,
    kind: 1,
    created_at: 10,
    content: "full content",
    tags: [],
  };
  const partial = { id: partialId, content: "short" };
  vi.mocked(getAuthorReactions).mockResolvedValueOnce({
    reactions: [
      { target_event: event },
      { target_event_id: partialId, target_event: partial },
      { target_event_id: missingId },
    ],
  });
  vi.mocked(fetchEventsById).mockResolvedValueOnce({
    [partialId]: { ...event, id: partialId },
    [missingId]: { ...event, id: missingId },
  });
  const page = await loadProfileActivityData(
    {
      lookupKey: pubkey,
      profile: { pubkey },
      profileRoute: "/profiles/" + pubkey,
      summaryRecord: null,
    },
    { tab: "reactions" },
    { focused: true }
  );
  expect(fetchEventsById).toHaveBeenCalledExactlyOnceWith([partialId, missingId], "shortTtl");
  expect(page.targetNotesById[completeId]).toBe(event);
  expect(page.targetNotesById[partialId]?.content).toBe("full content");
});

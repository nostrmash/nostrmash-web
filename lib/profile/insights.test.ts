import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/errors";
import { fetchApiJson } from "@/lib/api/http";
import { loadAuthorInsights } from "@/lib/profile/insights";

vi.mock("@/lib/api/http", async (original) => ({
  ...(await original<object>()),
  fetchApiJson: vi.fn(),
}));
const fetchJson = vi.mocked(fetchApiJson);
const bundle = {
  by_hour: [{ hour_of_day: 9, post_count: 7 }],
  by_day: [{ post_count: 7 }],
  topics: [{ hashtag: "nostr", usage_count: 3 }],
  top_notes: [{ event_id: "note", content: "An update" }],
  note_count: 7,
  note_count_delta: -2,
  media_mix: { text_only_count: 7 },
  partial: false,
};
afterEach(() => {
  vi.useRealTimers();
  fetchJson.mockReset();
});

it("loads every displayed section in one call and caches it for one minute per author", async () => {
  vi.useFakeTimers();
  fetchJson.mockResolvedValue(bundle);
  const key = "a".repeat(64);
  const first = await loadAuthorInsights(key);
  expect(first).toEqual({
    hours: [{ hour: 9, posts: 7 }],
    activeDays: 1,
    topics: [{ hashtag: "nostr", count: 3 }],
    notes: [{ id: "note", excerpt: "An update" }],
    comparison: "Published 7 notes in 30 days, 2 notes fewer than the previous 30 days.",
    mix: "text 7",
  });
  expect(fetchJson).toHaveBeenCalledWith(`/api/v1/authors/${key}/analytics/insights`, {
    cacheClass: "requestTime",
  });
  expect(await loadAuthorInsights(key)).toEqual(first);
  expect(fetchJson).toHaveBeenCalledTimes(1);
  await loadAuthorInsights("b".repeat(64));
  vi.advanceTimersByTime(60_000);
  await loadAuthorInsights(key);
  expect(fetchJson).toHaveBeenCalledTimes(3);
});

it("renders available sections and retries a partial bundle on the next visit", async () => {
  fetchJson
    .mockResolvedValueOnce({ ...bundle, topics: null, partial: true })
    .mockResolvedValue(bundle);
  const key = "c".repeat(64);
  expect(await loadAuthorInsights(key)).toMatchObject({ topics: [], mix: "text 7" });
  expect(await loadAuthorInsights(key)).toMatchObject({ topics: [{ hashtag: "nostr", count: 3 }] });
  expect(fetchJson).toHaveBeenCalledTimes(2);
});

it("uses the individual routes on a backend without the bundle", async () => {
  fetchJson
    .mockRejectedValueOnce(
      new ApiError({ path: "/analytics/insights", status: 404, message: "missing route" })
    )
    .mockResolvedValueOnce(bundle)
    .mockResolvedValueOnce({ items: bundle.topics })
    .mockResolvedValueOnce({ items: bundle.top_notes })
    .mockResolvedValueOnce({ summary: { media_mix: bundle.media_mix } });
  expect(await loadAuthorInsights("d".repeat(64))).toMatchObject({
    mix: "text 7",
    notes: [{ id: "note", excerpt: "An update" }],
  });
  expect(fetchJson).toHaveBeenCalledTimes(5);
});

it("does not fan out on an upstream failure", async () => {
  fetchJson.mockRejectedValueOnce(
    new ApiError({ path: "/analytics/insights", status: 503, message: "unavailable" })
  );
  expect(await loadAuthorInsights("e".repeat(64))).toBeNull();
  expect(fetchJson).toHaveBeenCalledTimes(1);
});

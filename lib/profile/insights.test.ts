import { afterEach, expect, it, vi } from "vitest";
import { fetchApiJson } from "@/lib/api/http";
import { loadAuthorInsights } from "@/lib/profile/insights";

vi.mock("@/lib/api/http", () => ({ fetchApiJson: vi.fn() }));
const fetchJson = vi.mocked(fetchApiJson);
afterEach(() => {
  vi.useRealTimers();
  fetchJson.mockReset();
});

it("reuses complete public insights for one author for one minute", async () => {
  vi.useFakeTimers();
  fetchJson.mockResolvedValue({});
  const first = await loadAuthorInsights("a".repeat(64));
  expect(first).not.toBeNull();
  expect(await loadAuthorInsights("a".repeat(64))).toEqual(first);
  expect(fetchJson).toHaveBeenCalledTimes(4);
  await loadAuthorInsights("b".repeat(64));
  vi.advanceTimersByTime(60_000);
  await loadAuthorInsights("a".repeat(64));
  expect(fetchJson).toHaveBeenCalledTimes(12);
});

it("retries the next time a section returned partial data", async () => {
  fetchJson
    .mockResolvedValue({})
    .mockResolvedValueOnce({})
    .mockRejectedValueOnce(new Error("timeout"));
  await loadAuthorInsights("c".repeat(64));
  await loadAuthorInsights("c".repeat(64));
  expect(fetchJson).toHaveBeenCalledTimes(8);
});

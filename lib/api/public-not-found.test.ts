import { expect, it, vi } from "vitest";
import { fetchApiJson } from "@/lib/api/http";
import { missingEntityKey } from "./public-not-found";
const path = (digit: string) => "/api/v1/notes/" + digit.repeat(64) + "/summary";

it("only collapses projection flags supported by the same endpoint", () => {
  const note = path("d");
  expect(missingEntityKey(note, new URLSearchParams({ include_activity: "false" }))).toBe(note);
  expect(missingEntityKey(note, new URLSearchParams({ include_display: "true" }))).toBeUndefined();
  expect(
    missingEntityKey("/api/v1/discovery/hashtags/nostr", new URLSearchParams({ window: "24h" }))
  ).toBeUndefined();
});

it("reuses explicit public 404s briefly and checks the index again after ingestion", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(50_000);
  const transport = vi.fn(async () =>
    Response.json({ error: { code: "not_found" } }, { status: 404 })
  );
  vi.stubGlobal("fetch", transport);
  try {
    await expect(fetchApiJson(path("a"))).rejects.toMatchObject({ status: 404 });
    await expect(fetchApiJson(path("a"))).rejects.toMatchObject({ status: 404 });
    expect(transport).toHaveBeenCalledOnce();
    now.mockReturnValue(62_000);
    transport.mockResolvedValueOnce(Response.json({ event: { id: "a".repeat(64) } }));
    await expect(fetchApiJson(path("a"))).resolves.toHaveProperty("event.id");
    expect(transport).toHaveBeenCalledTimes(2);
  } finally {
    now.mockRestore();
    vi.unstubAllGlobals();
  }
});

it("does not share rate limits, private responses, or signed transport overrides", async () => {
  const transport = vi.fn(async () =>
    Response.json({ error: { code: "not_found" } }, { status: 429 })
  );
  vi.stubGlobal("fetch", transport);
  try {
    await expect(fetchApiJson(path("b"))).rejects.toMatchObject({ status: 429 });
    transport.mockResolvedValueOnce(
      Response.json(
        { error: { code: "not_found" } },
        {
          status: 404,
          headers: { "cache-control": "private" },
        }
      )
    );
    await expect(fetchApiJson(path("b"))).rejects.toMatchObject({ status: 404 });
    await expect(fetchApiJson(path("b"))).rejects.toMatchObject({ status: 429 });
    transport.mockResolvedValueOnce(
      Response.json({ error: { code: "not_found" } }, { status: 404 })
    );
    await expect(
      fetchApiJson(path("b"), { init: { headers: { authorization: "fixture" } } })
    ).rejects.toMatchObject({ status: 404 });
    await expect(fetchApiJson(path("b"))).rejects.toMatchObject({ status: 429 });
    expect(transport).toHaveBeenCalledTimes(5);
  } finally {
    vi.unstubAllGlobals();
  }
});

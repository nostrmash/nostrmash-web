import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fetchApiJson, isApiTimeoutError } from "@/lib/api/http";
import { __resetLkgMemoryForTests } from "@/lib/api/last-known-good";
import type * as SentryModule from "@/lib/telemetry/sentry";

const captureApiError = vi.fn();
const headerGet = vi.fn<(name: string) => string | null>(() => null);

vi.mock("next/headers", () => ({
  headers: async () => ({
    get: (name: string) => headerGet(name),
  }),
}));

vi.mock("@/lib/telemetry/sentry", async () => {
  const actual = await vi.importActual<typeof SentryModule>("@/lib/telemetry/sentry");
  return {
    ...actual,
    captureApiError: (...args: unknown[]) => captureApiError(...args),
  };
});

describe("fetchApiJson timeouts", () => {
  beforeEach(() => {
    captureApiError.mockClear();
    headerGet.mockReset();
    headerGet.mockImplementation(() => null);
    __resetLkgMemoryForTests();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    __resetLkgMemoryForTests();
  });

  it("aborts slow upstream calls when no last-known-good entry exists", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => {
        return new Promise((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) return;
          signal.addEventListener("abort", () => {
            const error = new Error("Aborted");
            error.name = "AbortError";
            reject(error);
          });
        });
      })
    );

    await expect(
      fetchApiJson("/api/v1/discovery/home", { cacheClass: "shortTtl", timeoutMs: 20 })
    ).rejects.toThrow(/timed out/i);
  });

  it("detects timeout errors", () => {
    const abortError = new Error("Aborted");
    abortError.name = "AbortError";
    expect(isApiTimeoutError(abortError)).toBe(true);
    expect(isApiTimeoutError(new Error("API request timed out after 8000ms: /x"))).toBe(true);
    expect(isApiTimeoutError(new Error("API 500: boom"))).toBe(false);
  });

  it("rejects redirects on sensitive POSTs using a Workers-compatible request", async () => {
    const body = JSON.stringify({ pubkey: "fixture" });
    const fetchMock = vi.fn().mockResolvedValue(Response.redirect("https://other.example/", 307));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      fetchApiJson("/api/v1/relays/optimize", { sensitive: true, init: { method: "POST", body } })
    ).rejects.toThrow("Sensitive API request received an unexpected redirect");
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/\/api\/v1\/relays\/optimize$/),
      expect.objectContaining({ body, cache: "no-store", method: "POST", redirect: "manual" })
    );
    expect(captureApiError).not.toHaveBeenCalled();
  });

  it("reports a sensitive upstream edge challenge using bounded metadata only", async () => {
    const mock = vi.fn().mockResolvedValue(
      new Response("private response", {
        status: 403,
        headers: { "cf-mitigated": "challenge", "cf-ray": "a63aba0fb805898e-LAX" },
      })
    );
    vi.stubGlobal("fetch", mock);
    await expect(
      fetchApiJson("/api/v1/relays/verify", {
        sensitive: true,
        init: { method: "POST", body: "{}" },
      })
    ).rejects.toMatchObject({
      status: 403,
      code: "upstream_challenged",
      upstreamRay: "a63aba0fb805898e-LAX",
      body: undefined,
    });
    expect(mock).toHaveBeenCalledTimes(1);
    expect(captureApiError).not.toHaveBeenCalled();
  });

  it("retries subrequests that hit a Cloudflare challenge and returns the clean response", async () => {
    const challenge = () =>
      new Response("<html>Just a moment...</html>", {
        status: 403,
        headers: { "content-type": "text/html", "cf-mitigated": "challenge" },
      });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(challenge())
      .mockResolvedValueOnce(challenge())
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ hashtag: "nsfw", notes: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      fetchApiJson("/api/v1/discovery/hashtags/nsfw/notes", { cacheClass: "requestTime" })
    ).resolves.toMatchObject({ hashtag: "nsfw" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("throws after persistent challenges when no last-known-good entry exists", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response("<html>Just a moment...</html>", {
          status: 403,
          headers: { "content-type": "text/html", "cf-mitigated": "challenge" },
        })
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      fetchApiJson("/api/v1/discovery/hashtags/nsfw/notes", { cacheClass: "requestTime" })
    ).rejects.toMatchObject({ status: 403 });
    // Initial attempt plus one retry per configured backoff.
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("records 404/429 as expected (breadcrumb path) without treating them as incidents", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ message: "hashtag not found" }), {
            status: 404,
            headers: { "content-type": "application/json", "x-request-id": "req-1" },
          })
      )
    );

    await expect(fetchApiJson("/api/v1/discovery/hashtags/missing")).rejects.toMatchObject({
      status: 404,
    });

    expect(captureApiError).toHaveBeenCalledWith(
      expect.objectContaining({ status: 404 }),
      expect.objectContaining({ kind: "expected" })
    );
  });

  it.each([
    ["users", "/summary", "explicit", "no-store", "completed-profile", true],
    ["users", "/summary", undefined, "no-store", "completed-profile", false],
    ["users", "/summary", "explicit", "public", "completed-profile", false],
    ["users", "/summary", "explicit", "no-store", "unknown", false],
    ["profiles", "", "explicit", "no-store", "completed-profile", false],
    ["notes", "/summary", "explicit", "no-store", "completed-profile", false],
  ] as const)(
    "checks the completed miss contract for %s / %s / %s / %s / %s",
    async (resource, suffix, lookup_status, control, proof, completed) => {
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValueOnce(
            Response.json(
              { error: { code: "not_found" } },
              {
                status: 404,
                headers: { "cache-control": control, "x-nostrmash-lookup-evidence": proof },
              }
            )
          )
      );
      const path = "/api/v1/" + resource + "/" + "cd".repeat(32) + suffix;
      await expect(fetchApiJson(path, { query: { lookup_status } })).rejects.toMatchObject({
        status: 404,
        isCompletedProfileMiss: completed,
      });
    }
  );

  it.each([
    { status: 503, code: "lookup_unavailable", query: { lookup_status: "explicit" } },
    { status: 404, code: "not_found", query: undefined },
  ])(
    "makes one attempt per request for an uncached lookup response with status $status",
    async ({ status, code, query }) => {
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(
          Response.json(
            { error: { code } },
            {
              status,
              headers: { "cache-control": "no-store" },
            }
          )
        )
        .mockResolvedValueOnce(Response.json({ pubkey: "recovered" }));
      vi.stubGlobal("fetch", fetch);
      const path = `/api/v1/profiles/${"ad".repeat(32)}`;

      await expect(fetchApiJson(path, { query })).rejects.toMatchObject({ status, code });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(captureApiError).toHaveBeenCalledWith(
        expect.objectContaining({ status, code }),
        expect.objectContaining({ kind: "expected" })
      );
      await expect(fetchApiJson(path, { query })).resolves.toEqual({ pubkey: "recovered" });
      expect(fetch).toHaveBeenCalledTimes(2);
    }
  );

  it("forwards the visitor address so server renders do not share one rate-limit bucket", async () => {
    headerGet.mockImplementation((name: string) =>
      name === "cf-connecting-ip" ? "203.0.113.44" : null
    );
    const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 })
    );
    vi.stubGlobal("fetch", fetchMock);

    await fetchApiJson("/api/v1/discovery/home");

    const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(headers.get("cf-connecting-ip")).toBe("203.0.113.44");
    expect(headers.get("x-forwarded-for")).toBe("203.0.113.44");
    expect(headers.get("x-real-ip")).toBe("203.0.113.44");
    expect(headers.get("x-nostrmash-visitor-ip")).toBe("203.0.113.44");
  });

  it.each(["12", "Sat, 01 Jan 2028 00:00:12 GMT"])(
    "honors note Retry-After %s for the limited visitor across bundle reads",
    async (retryAfter) => {
      const now = Date.parse("Sat, 01 Jan 2028 00:00:00 GMT");
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      let ip = "203.0.113.72";
      headerGet.mockImplementation((name: string) => (name === "cf-connecting-ip" ? ip : null));
      const fetcher = vi
        .fn()
        .mockResolvedValueOnce(
          new Response("", { status: 429, headers: { "retry-after": retryAfter } })
        )
        .mockImplementation(async () => Response.json({}));
      const read = (path: string) => fetchApiJson(path, { fetcher });
      await expect(read("/api/v1/notes/a/summary")).rejects.toMatchObject({ status: 429 });
      clock.mockReturnValue(now + 2100);
      await expect(read("/api/v1/threads/b")).rejects.toMatchObject({
        status: 429,
        retryAfter: "10",
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
      await read("/api/v1/events/a");
      ip = "203.0.113.73";
      await read("/api/v1/threads/b");
      ip = "203.0.113.72";
      clock.mockReturnValue(now + 12000);
      await read("/api/v1/threads/b");
      expect(fetcher).toHaveBeenCalledTimes(4);
    }
  );

  it("keeps an explicit client address instead of replacing it", async () => {
    headerGet.mockImplementation(() => "203.0.113.44");
    const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 })
    );
    vi.stubGlobal("fetch", fetchMock);

    await fetchApiJson("/api/v1/discovery/home", {
      init: { headers: { "CF-Connecting-IP": "198.51.100.8" } },
    });

    const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(headers.get("cf-connecting-ip")).toBe("198.51.100.8");
    expect(headers.get("x-forwarded-for")).toBeNull();
  });
});

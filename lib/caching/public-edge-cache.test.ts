import { describe, expect, it, vi } from "vitest";

import { SECTION_ERROR_REQUEST_HEADER, markSectionError } from "./section-error-signal";
import { isNonceDocumentRequest } from "./document-admission";
import {
  ENTITY_EDGE_CACHE_CONTROL,
  PUBLIC_EDGE_CACHE_CONTROL,
  SECTION_ERROR_RESPONSE_HEADER,
  documentCacheRequest,
  RecentEntityVisits,
  isNoteOrProfileFlight,
  preparePublicEdgeDocument,
  publicEdgeCacheHeaders,
  respondWithPublicEdgeCache,
  sampleDocumentCache,
  type DocumentCache,
} from "./public-edge-cache";

const VIEWER = "f".repeat(64);

function response(status = 200, headers?: HeadersInit, body = "ok") {
  return new Response(body, { status, headers });
}

function createCache() {
  const store = new Map<string, Response>();
  const controls: Array<string | null> = [];
  const cache: DocumentCache = {
    async match(request) {
      const found = store.get(request.url);
      return found ? found.clone() : undefined;
    },
    async put(request, stored) {
      controls.push(stored.headers.get("Cache-Control"));
      store.set(request.url, stored.clone());
    },
  };
  return { cache, controls, size: () => store.size };
}

async function settle(
  result: Response | null,
  pending: Promise<unknown>[]
): Promise<{ response: Response | null; body: string }> {
  const body = (await result?.text()) ?? "";
  await Promise.all(pending);
  return { response: result, body };
}

describe("isNoteOrProfileFlight", () => {
  it.each([
    ["/notes/abc", "1", true],
    ["/profiles/abc", "1", true],
    ["/notes/abc", "", false],
    ["/profiles/abc", "", false],
    ["/notes/abc/opengraph-image", "1", false],
    ["/hashtags/nostr/notes", "1", false],
  ])("matches %s with RSC header %j as %s", (pathname, rsc, expected) => {
    const request = new Request(`https://nostrmash.com${pathname}`, { headers: { rsc } });
    expect(isNoteOrProfileFlight(request, pathname)).toBe(expected);
  });
});

describe("nonced document bypass", () => {
  it.each(["/profiles/abc", "/notes/abc", "/hashtags/nostr/notes", "/search"])(
    "bypasses shared lookup on normal HTML for %s",
    (path) => {
      expect(isNonceDocumentRequest(new Request(`https://nostrmash.com${path}`), path)).toBe(true);
    }
  );

  it.each([
    ["/profiles/abc", { rsc: "1" }],
    ["/profiles/abc", { "next-router-prefetch": "1" }],
    ["/search", { purpose: "prefetch" }],
    ["/notes/abc/opengraph-image", {}],
    ["/hashtags/abc.png", {}],
    ["/trending/notes", {}],
  ])("retains existing routing for %s with %j", (path, headers) => {
    const request = new Request(`https://nostrmash.com${path}`, { headers });
    expect(isNonceDocumentRequest(request, path)).toBe(false);
  });
});

describe("publicEdgeCacheHeaders", () => {
  it("caches the stable public pages for 60 seconds", () => {
    const headers = publicEdgeCacheHeaders(new URL("https://nostrmash.com/relays"), response());
    expect(headers?.get("Cache-Control")).toBe(PUBLIC_EDGE_CACHE_CONTROL);
    expect(headers?.get("Vary")).toBe("RSC, Next-Router-Prefetch");
  });

  it("keeps the homepage from mixing language-cookie visitors with everyone else", () => {
    const headers = publicEdgeCacheHeaders(new URL("https://nostrmash.com/"), response());
    expect(headers?.get("Vary")).toContain("Cookie");
  });

  it("keeps varying rankings on the cookie after lang and viewer are in the query", () => {
    const ready = publicEdgeCacheHeaders(
      new URL(`https://nostrmash.com/?lang=de&viewer=${VIEWER}&window=7d`),
      response()
    );
    expect(ready?.get("Vary")).toContain("Cookie");
  });

  it("preserves an existing Vary list and drops router headers that are not cached", () => {
    const headers = publicEdgeCacheHeaders(
      new URL("https://nostrmash.com/methodology"),
      response(200, {
        Vary: "Accept-Encoding, Next-Router-State-Tree, Next-Router-Segment-Prefetch",
      })
    );
    expect(headers?.get("Vary")).toBe("Accept-Encoding, RSC, Next-Router-Prefetch");
  });

  it("caches rankings, stats, and search for 60 seconds", () => {
    for (const path of [
      "/trending/notes",
      "/discovery/profiles/rising",
      "/stats",
      "/stats/people",
      "/search",
    ]) {
      const headers = publicEdgeCacheHeaders(new URL(`https://nostrmash.com${path}`), response());
      expect(headers?.get("Cache-Control")).toBe(PUBLIC_EDGE_CACHE_CONTROL);
    }
  });

  it("keeps a ranking without its cookie param from being shared", () => {
    const trending = publicEdgeCacheHeaders(
      new URL("https://nostrmash.com/trending/notes"),
      response()
    );
    expect(trending?.get("Vary")).toContain("Cookie");

    const followed = publicEdgeCacheHeaders(
      new URL("https://nostrmash.com/discovery/profiles/followed"),
      response()
    );
    expect(followed?.get("Vary")).toContain("Cookie");

    const search = publicEdgeCacheHeaders(new URL("https://nostrmash.com/search"), response());
    expect(search?.get("Vary")).toContain("Cookie");
  });

  it("keeps a browser from reusing a ranking after its cookies change", () => {
    for (const path of [
      "/trending/notes?lang=de",
      `/trending/notes?lang=de&viewer=${VIEWER}`,
      `/discovery/profiles/followed?viewer=${VIEWER}`,
    ]) {
      const headers = publicEdgeCacheHeaders(new URL(`https://nostrmash.com${path}`), response());
      expect(headers?.get("Vary")).toContain("Cookie");
    }

    const search = publicEdgeCacheHeaders(
      new URL("https://nostrmash.com/search?q=nostr&lang=de"),
      response()
    );
    expect(search?.get("Vary")).not.toContain("Cookie");
  });

  it("caches entity pages longer and does not vary them on cookies", () => {
    for (const path of [
      "/notes/abc",
      "/profiles/abc",
      "/hashtags/nostr",
      "/hashtags/nostr/notes",
      "/domains/example.com",
      "/relays/relay.example",
    ]) {
      const headers = publicEdgeCacheHeaders(new URL(`https://nostrmash.com${path}`), response());
      expect(headers?.get("Cache-Control")).toBe(ENTITY_EDGE_CACHE_CONTROL);
      expect(headers?.get("Vary")).not.toContain("Cookie");
    }
  });

  it("keeps relay health on the short shared cache", () => {
    const headers = publicEdgeCacheHeaders(
      new URL("https://nostrmash.com/relays/health"),
      response()
    );
    expect(headers?.get("Cache-Control")).toBe(PUBLIC_EDGE_CACHE_CONTROL);
  });

  it("leaves personal pages, APIs, errors, and cookie-setting responses uncached", () => {
    expect(publicEdgeCacheHeaders(new URL("https://nostrmash.com/me"), response())).toBeNull();
    expect(
      publicEdgeCacheHeaders(new URL("https://nostrmash.com/api/link-preview"), response())
    ).toBeNull();
    expect(
      publicEdgeCacheHeaders(new URL("https://nostrmash.com/methodology"), response(500))
    ).toBeNull();
    expect(
      publicEdgeCacheHeaders(
        new URL("https://nostrmash.com/"),
        response(200, { "Set-Cookie": "nm_lang=de" })
      )
    ).toBeNull();
  });
});

describe("origin cache safety", () => {
  it.each([
    ["Cache-Control", "private, no-store"],
    ["Cache-Control", "public, max-age=0"],
    ["CDN-Cache-Control", "no-store"],
    ["Vary", "Accept-Language"],
    ["Vary", "*"],
    ["Vary", "Cookie"],
  ])("preserves origin policy %s: %s", (name, value) => {
    const origin = response(200, { [name]: value });
    expect(preparePublicEdgeDocument(new URL("https://nostrmash.com/"), origin)).toEqual({
      response: origin,
      eligible: false,
    });
  });
});

it("keeps a nonce-bearing response private and preserves its CSP and body", async () => {
  const origin = new Response('<script nonce="fixture">0</script>', {
    headers: {
      "content-security-policy": "script-src 'nonce-fixture'",
      "cache-control": "public",
    },
  });
  const { response: result, eligible } = preparePublicEdgeDocument(
    new URL("https://nostrmash.com/"),
    origin
  );
  expect(eligible).toBe(false);
  expect(result.headers.get("cache-control")).toBe("private, no-store");
  expect(result.headers.get("content-security-policy")).toBe("script-src 'nonce-fixture'");
  expect(await result.text()).toContain('nonce="fixture"');
});

describe("preparePublicEdgeDocument", () => {
  it("does not read an entity body to decide the cache", async () => {
    let read = false;
    const body = new ReadableStream({
      pull(controller) {
        read = true;
        controller.enqueue(new TextEncoder().encode("Couldn’t load this section"));
        controller.close();
      },
    });
    const { response: cached, eligible } = preparePublicEdgeDocument(
      new URL("https://nostrmash.com/hashtags/bitcoin/notes"),
      new Response(body, { status: 200 })
    );
    expect(read).toBe(false);
    expect(eligible).toBe(true);
    expect(cached.headers.get("Cache-Control")).toBe(ENTITY_EDGE_CACHE_CONTROL);
    expect(await cached.text()).toContain("Couldn’t load this section");
  });

  it("keeps a failed section out of the cache when the response says so", () => {
    const { response: cached, eligible } = preparePublicEdgeDocument(
      new URL("https://nostrmash.com/hashtags/bitcoin/notes"),
      new Response("ok", { status: 200, headers: { [SECTION_ERROR_RESPONSE_HEADER]: "1" } })
    );
    expect(eligible).toBe(false);
    expect(cached.headers.get("Cache-Control")).toBe("private, no-store");
    expect(cached.headers.get(SECTION_ERROR_RESPONSE_HEADER)).toBeNull();
  });

  it("streams a ranking without reading the body for the error mark", async () => {
    const { response: cached } = preparePublicEdgeDocument(
      new URL("https://nostrmash.com/"),
      new Response("Couldn’t load this section", { status: 200 })
    );
    expect(cached.headers.get("Cache-Control")).toBe(PUBLIC_EDGE_CACHE_CONTROL);
  });
});

describe("documentCacheRequest", () => {
  it("keys RSC and prefetch, and ignores the router state tree", () => {
    const html = documentCacheRequest(new Request("https://nostrmash.com/relays"));
    const rsc = documentCacheRequest(
      new Request("https://nostrmash.com/relays", {
        headers: {
          rsc: "1",
          "next-router-prefetch": "1",
          "next-router-state-tree": "%5B%22%22%5D",
          "next-router-segment-prefetch": "/relays",
        },
      })
    );
    const sameTree = documentCacheRequest(
      new Request("https://nostrmash.com/relays", {
        headers: { rsc: "1", "next-router-prefetch": "1", "next-router-state-tree": "other" },
      })
    );

    expect(html.url).not.toBe(rsc.url);
    expect(rsc.url).toBe(sameTree.url);
    expect(new URL(rsc.url).searchParams.get("__nm_rsc")).toBe("1");
    expect(new URL(rsc.url).searchParams.get("__nm_prefetch")).toBe("1");
    expect(rsc.url).not.toContain("state-tree");
  });

  it("does not put an unrelated cookie in the key", () => {
    const anonymous = documentCacheRequest(new Request("https://nostrmash.com/relays"));
    const other = documentCacheRequest(
      new Request("https://nostrmash.com/relays", { headers: { cookie: "session=a" } })
    );
    expect(anonymous.url).toBe(other.url);
  });

  it("separates a ranking whose 30-day option is hidden", () => {
    const open = documentCacheRequest(new Request("https://nostrmash.com/?window=7d"));
    const hidden = documentCacheRequest(
      new Request("https://nostrmash.com/?window=7d", { headers: { cookie: "nm_no_30d=1" } })
    );
    expect(open.url).not.toBe(hidden.url);
    expect(new URL(hidden.url).searchParams.get("__nm_no30d")).toBe("1");
  });
});

describe("respondWithPublicEdgeCache", () => {
  async function render(
    request: Request,
    origin: (request: Request) => Promise<Response>,
    options?: {
      maxCacheBytes?: number;
      cache?: DocumentCache | null;
      cacheVersion?: string;
      recentVisits?: RecentEntityVisits;
    }
  ) {
    const pending: Promise<unknown>[] = [];
    const bucket = options?.cache === undefined ? createCache() : null;
    const result = await respondWithPublicEdgeCache({
      request,
      cache: options?.cache === undefined ? bucket!.cache : options.cache,
      origin,
      waitUntil: (promise) => {
        pending.push(promise);
      },
      maxCacheBytes: options?.maxCacheBytes,
      cacheVersion: options?.cacheVersion,
      recentVisits: options?.recentVisits,
    });
    const settled = await settle(result, pending);
    return { ...settled, bucket };
  }

  it("serves a second request from the cache", async () => {
    let renders = 0;
    const origin = () => {
      renders += 1;
      return Promise.resolve(new Response("home"));
    };
    const bucket = createCache();
    const first = await render(new Request("https://nostrmash.com/relays"), origin, {
      cache: bucket.cache,
    });
    const second = await render(new Request("https://nostrmash.com/relays"), origin, {
      cache: bucket.cache,
    });

    expect(renders).toBe(1);
    expect(first.body).toBe("home");
    expect(second.body).toBe("home");
    expect(first.response?.headers.get("Cache-Control")).toBe("private, no-store");
    expect(second.response?.headers.get("Cache-Control")).toBe(PUBLIC_EDGE_CACHE_CONTROL);
  });

  it.each([
    [200, "Vary", "Accept-Language"],
    [200, "Set-Cookie", "fixture=1"],
    [200, "CDN-Cache-Control", "no-store"],
    [404, "Content-Type", "text/html"],
  ])(
    "rejects origin status %s with %s even with the public max-age",
    async (status, name, value) => {
      const { response: result, bucket } = await render(
        new Request("https://nostrmash.com/relays"),
        async () => response(status, { "Cache-Control": PUBLIC_EDGE_CACHE_CONTROL, [name]: value })
      );
      expect(result?.status).toBe(status);
      expect(result?.headers.get(name)).toBe(value);
      expect(bucket?.size()).toBe(0);
    }
  );

  it.each(["notes", "profiles", "hashtags", "domains", "relays"])(
    "stores full %s HTML on a repeat visit only",
    async (route) => {
      const bucket = createCache();
      const options = {
        cache: bucket.cache,
        recentVisits: new RecentEntityVisits(),
        cacheVersion: "a",
      };
      const request = new Request(`https://nostrmash.com/${route}/abc`);
      const origin = vi.fn(async () => new Response(`render ${origin.mock.calls.length}`));

      const first = await render(request, origin, options);
      expect(first.body).toBe("render 1");
      expect(first.response?.headers.get("Cache-Control")).toBe("private, no-store");
      expect(bucket.controls).toEqual([]);
      expect(await bucket.cache.match(documentCacheRequest(request, "a"))).toBeUndefined();

      const second = await render(request, origin, options);
      const third = await render(request, origin, options);
      expect(second.body).toBe("render 2");
      expect(third.body).toBe("render 2");
      expect(origin).toHaveBeenCalledTimes(2);
      expect(bucket.controls).toEqual([ENTITY_EDGE_CACHE_CONTROL]);

      const newBuild = await render(request, origin, { ...options, cacheVersion: "b" });
      expect(newBuild.body).toBe("render 3");
      expect(await bucket.cache.match(documentCacheRequest(request, "b"))).toBeUndefined();
    }
  );

  it("expires visit markers and bounds their count and key size", () => {
    const visits = new RecentEntityVisits();
    const clock = vi.spyOn(Date, "now").mockReturnValue(100);
    try {
      visits.record("first");
      expect(visits.has("first")).toBe(true);
      for (let i = 0; i < 2048; i++) visits.record(String(i));
      expect(visits.has("first")).toBe(false);
      visits.record("x".repeat(1025));
      expect(visits.has("x".repeat(1025))).toBe(false);
      clock.mockReturnValue(600_100);
      expect(visits.has("2047")).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });
  it("does not mark a partial first visit as eligible for caching", async () => {
    const bucket = createCache();
    const request = new Request("https://nostrmash.com/notes/abc");
    const options = { cache: bucket.cache, recentVisits: new RecentEntityVisits() };
    await render(
      request,
      async (req) => {
        markSectionError(req.headers.get(SECTION_ERROR_REQUEST_HEADER) ?? "");
        return new Response("partial");
      },
      options
    );
    expect(bucket.size()).toBe(0);
    await render(request, async () => new Response("clean"), options);
    expect(bucket.controls).toEqual([]);
  });

  it.each([
    "/hashtags/bitcoin/notes?window=all",
    "/profiles/abc?tab=replies",
    "/notes/abc?replies_cursor=page2",
  ])("keeps pagination documents for %s within their Worker version", async (path) => {
    const bucket = createCache();
    const request = new Request(`https://nostrmash.com${path}`);
    const get = (cacheVersion: string, body: string) =>
      render(request, async () => new Response(body), { cache: bucket.cache, cacheVersion });

    expect((await get("build-1", "old pagination action")).body).toBe("old pagination action");
    expect((await get("build-2", "new pagination action")).body).toBe("new pagination action");
    expect((await get("build-2", "unexpected rerender")).body).toBe("new pagination action");
  });

  it("strips the state tree before render and shares that document", async () => {
    let seen: Request | undefined;
    const { bucket } = await render(
      new Request("https://nostrmash.com/methodology", {
        headers: { rsc: "1", "next-router-state-tree": "a", "next-router-segment-prefetch": "b" },
      }),
      (request) => {
        seen = request;
        return Promise.resolve(new Response("full"));
      }
    );

    expect(seen?.headers.get("next-router-state-tree")).toBeNull();
    expect(seen?.headers.get("next-router-segment-prefetch")).toBeNull();
    expect(seen?.headers.get("rsc")).toBe("1");
    expect(seen?.headers.get(SECTION_ERROR_REQUEST_HEADER)).toBeTruthy();
    expect(bucket?.size()).toBe(1);
  });

  it("does not store an entity page that failed a section", async () => {
    const { response, body, bucket } = await render(
      new Request("https://nostrmash.com/hashtags/bitcoin/notes"),
      (request) => {
        markSectionError(request.headers.get(SECTION_ERROR_REQUEST_HEADER) ?? "");
        return Promise.resolve(new Response("Couldn’t load this section"));
      }
    );

    expect(response?.headers.get("Cache-Control")).toBe("private, no-store");
    expect(body).toContain("Couldn’t load this section");
    expect(bucket?.size()).toBe(0);
  });

  it("stores a clean entity page for the edge and does not pin it on the first browser", async () => {
    const { response, bucket } = await render(new Request("https://nostrmash.com/notes/abc"), () =>
      Promise.resolve(new Response("<article>note</article>"))
    );

    expect(response?.headers.get("Cache-Control")).toBe("private, no-store");
    expect(bucket?.controls).toEqual([ENTITY_EDGE_CACHE_CONTROL]);
  });

  it("keeps a partial shared page out of the cache", async () => {
    const { response, bucket } = await render(new Request("https://nostrmash.com/"), (request) => {
      markSectionError(request.headers.get(SECTION_ERROR_REQUEST_HEADER) ?? "");
      return Promise.resolve(new Response("Couldn’t load this section"));
    });

    expect(response?.headers.get("Cache-Control")).toBe("private, no-store");
    expect(bucket?.size()).toBe(0);
  });

  it("skips the cache when a language or viewer cookie would redirect", async () => {
    let renders = 0;
    const origin = () => {
      renders += 1;
      return Promise.resolve(new Response("nope"));
    };

    const home = await render(
      new Request("https://nostrmash.com/", { headers: { cookie: "nm_lang=de" } }),
      origin
    );
    const withViewer = await render(
      new Request("https://nostrmash.com/?lang=de", { headers: { cookie: `nm_viewer=${VIEWER}` } }),
      origin
    );
    const search = await render(
      new Request("https://nostrmash.com/search", { headers: { cookie: "other=1; nm_lang=de" } }),
      origin
    );
    const followed = await render(
      new Request("https://nostrmash.com/discovery/profiles/followed", {
        headers: { cookie: `nm_viewer=${VIEWER}` },
      }),
      origin
    );

    expect(home.response).toBeNull();
    expect(withViewer.response).toBeNull();
    expect(search.response).toBeNull();
    expect(followed.response).toBeNull();
    expect(renders).toBe(0);
  });

  it("shares the document across unrelated cookies", async () => {
    let renders = 0;
    const origin = () => {
      renders += 1;
      return Promise.resolve(new Response("shared"));
    };
    const bucket = createCache();
    await render(
      new Request("https://nostrmash.com/relays", { headers: { cookie: "session=a" } }),
      origin,
      { cache: bucket.cache }
    );
    await render(
      new Request("https://nostrmash.com/relays", { headers: { cookie: "session=b" } }),
      origin,
      { cache: bucket.cache }
    );
    const allLanguages = await render(
      new Request("https://nostrmash.com/", { headers: { cookie: "nm_lang=all" } }),
      origin,
      { cache: bucket.cache }
    );

    expect(renders).toBe(2);
    expect(allLanguages.response).not.toBeNull();
  });

  it("does not store an oversized entity body", async () => {
    const { body, bucket } = await render(
      new Request("https://nostrmash.com/profiles/abc"),
      () => Promise.resolve(new Response("0123456789")),
      { maxCacheBytes: 4 }
    );
    expect(body).toBe("0123456789");
    expect(bucket?.size()).toBe(0);
  });

  it("keeps cache reads behind a slow client and cancels an abandoned render", async () => {
    let pulls = 0;
    let cancelled = false;
    const bucket = createCache();
    const pending: Promise<unknown>[] = [];
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(Uint8Array.of(++pulls));
        if (pulls === 32) controller.close();
      },
      cancel() {
        cancelled = true;
        // A renderer's stalled cleanup must not keep the client stream open.
        return new Promise<void>(() => {});
      },
    });

    const result = await respondWithPublicEdgeCache({
      request: new Request("https://nostrmash.com/hashtags/bitcoin/notes"),
      cache: bucket.cache,
      origin: async () => new Response(body),
      waitUntil: (promise) => pending.push(promise),
      maxCacheBytes: 4,
    });

    const reader = result!.body!.getReader();
    expect(await reader.read()).toEqual({ value: Uint8Array.of(1), done: false });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pulls).toBeLessThanOrEqual(4);
    await reader.cancel();
    await Promise.all(pending);
    expect(cancelled).toBe(true);
    expect(bucket.size()).toBe(0);
  });

  it("releases a disconnected request before headers and cancels a late render", async () => {
    const abort = new AbortController();
    const cancel = vi.fn();
    const waitUntil = vi.fn();
    let deliver!: (response: Response) => void;
    let started!: () => void;
    const rendering = new Promise<void>((resolve) => {
      started = resolve;
    });
    const pending = respondWithPublicEdgeCache({
      request: new Request("https://nostrmash.com/notes/example", { signal: abort.signal }),
      origin: () =>
        new Promise((resolve) => {
          deliver = resolve;
          started();
        }),
      cache: createCache().cache,
      waitUntil,
    });
    await rendering;
    abort.abort();
    expect((await pending)?.status).toBe(499);
    deliver(new Response(new ReadableStream({ cancel })));
    await Promise.resolve();
    expect(cancel).toHaveBeenCalledOnce();
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it("settles a pending body read when the request disconnects before the first byte", async () => {
    const abort = new AbortController();
    const cancel = vi.fn();
    const originBody = new ReadableStream<Uint8Array>({ cancel });
    const waitUntil = vi.fn();
    const bucket = createCache();
    const response = await respondWithPublicEdgeCache({
      request: new Request("https://nostrmash.com/notes/abc", { signal: abort.signal }),
      origin: async () => new Response(originBody),
      cache: bucket.cache,
      waitUntil,
    });
    const read = response!.body!.getReader().read();
    abort.abort();
    await expect(read).rejects.toMatchObject({ name: "AbortError" });
    expect(cancel).toHaveBeenCalledOnce();
    expect(waitUntil).not.toHaveBeenCalled();
    expect(bucket.size()).toBe(0);
  });

  it("follows a saved discovery window instead of serving the default ranking", async () => {
    let renders = 0;
    const origin = () => {
      renders += 1;
      return Promise.resolve(new Response("ranking"));
    };
    const saved = await render(
      new Request("https://nostrmash.com/", { headers: { cookie: "nm_win=7d" } }),
      origin
    );
    const rejectedMonth = await render(
      new Request("https://nostrmash.com/?window=30d", { headers: { cookie: "nm_no_30d=1" } }),
      origin
    );
    const uncertain = await render(
      new Request("https://nostrmash.com/", {
        headers: { cookie: "nm_win=30d; nm_no_30d=1" },
      }),
      origin
    );

    expect(saved.response).toBeNull();
    expect(rejectedMonth.response).toBeNull();
    expect(uncertain.response).toBeNull();
    expect(renders).toBe(0);
  });

  it("shares an explicit window across the cookie that only remembers it", async () => {
    let renders = 0;
    const origin = () => {
      renders += 1;
      return Promise.resolve(new Response("week"));
    };
    const bucket = createCache();
    await render(
      new Request("https://nostrmash.com/?window=7d", { headers: { cookie: "nm_win=7d" } }),
      origin,
      { cache: bucket.cache }
    );
    const second = await render(new Request("https://nostrmash.com/?window=7d"), origin, {
      cache: bucket.cache,
    });

    expect(renders).toBe(1);
    expect(second.body).toBe("week");
  });

  it("leaves video previews, personal pages, and other methods to the caller", async () => {
    let renders = 0;
    const origin = () => {
      renders += 1;
      return Promise.resolve(new Response("x"));
    };
    expect(
      (await render(new Request("https://nostrmash.com/video-frame"), origin)).response
    ).toBeNull();
    expect((await render(new Request("https://nostrmash.com/me"), origin)).response).toBeNull();
    expect(
      (await render(new Request("https://nostrmash.com/", { method: "POST" }), origin)).response
    ).toBeNull();
    expect(renders).toBe(0);
  });
});

describe("sampled document-cache outcomes", () => {
  it("reports the final store decision and a subsequent hit exactly once", async () => {
    const { cache } = createCache();
    const outcomes: string[] = [];
    async function read(path: string, size: number, partial = false) {
      const pending: Promise<unknown>[] = [];
      const result = await respondWithPublicEdgeCache({
        request: new Request("https://nostrmash.com/notes/" + path),
        cache,
        origin: async (req) => {
          if (partial)
            markSectionError(req.headers.get(SECTION_ERROR_REQUEST_HEADER)!, {
              section: "thread_replies",
              category: "rate_limited",
            });
          return response(200, undefined, "rendered");
        },
        maxCacheBytes: size,
        report: (outcome, failure) => {
          outcomes.push(outcome);
          if (outcome === "miss_partial")
            expect(failure).toEqual({ section: "thread_replies", category: "rate_limited" });
          else expect(failure).toBeUndefined();
        },
        waitUntil: (p) => pending.push(p),
      });
      expect((await settle(result, pending)).body).toBe("rendered");
    }
    await read("a", 10);
    await read("a", 10);
    await read("b", 2);
    await read("c", 10, true);
    expect(outcomes).toEqual(["miss_stored", "hit", "miss_oversize", "miss_partial"]);
  });
  it("logs only bounded labels for a sampled request", () => {
    const sample = vi.spyOn(Math, "random").mockReturnValue(0);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const url = new URL(
        "https://nostrmash.com/profiles/private-id?tab=private-value&q=private-query"
      );
      sampleDocumentCache(new Request(url), url)?.("hit");
      expect(log).toHaveBeenCalledExactlyOnceWith({
        message: "document_cache",
        route: "profiles",
        tab: "notes",
        mode: "html",
        outcome: "hit",
      });
      sample.mockReturnValue(0.5);
      expect(sampleDocumentCache(new Request(url), url)).toBeUndefined();
    } finally {
      sample.mockRestore();
      log.mockRestore();
    }
  });
});

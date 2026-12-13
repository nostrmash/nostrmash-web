import { parseProfileActivityTab } from "@/lib/profile/activity-tabs";
import { isSearchTab } from "@/lib/search-params/search";
import {
  DISCOVERY_30D_HIDDEN_COOKIE,
  DISCOVERY_LAST_WINDOW_COOKIE,
  DISCOVERY_WINDOW_PREFERENCE_COOKIE,
  discoveryWindowPreferenceHref,
} from "@/lib/discover/discovery-window-session";
import {
  takeSectionError,
  SECTION_ERROR_REQUEST_HEADER,
  type SectionFailure,
} from "@/lib/caching/section-error-signal";
import { RANKING_PATHS, VIEWER_ONLY_PATHS } from "@/lib/routing/ranking-paths";
import { LANGUAGE_COOKIE, resolveLanguagePreference } from "@/lib/search-params/language";
import type { RouteSearchParams } from "@/lib/search-params/pagination";
import { resolveRankingPreference } from "@/lib/search-params/ranking-decision";
import { VIEWER_COOKIE, resolveViewerPreference } from "@/lib/search-params/viewer";
import { isStatsWindow, readStatsWindow } from "@/lib/search-params/window";

/**
 * Public documents, cached inside the Worker with `caches.default`.
 *
 * Workers Caching stays off (`wrangler.jsonc`). While it is on, every request
 * is billed — static assets and cache hits included — and a path cannot be
 * excluded. Assets are free only when it is off. A hit here still invokes the
 * Worker (one request, almost no CPU) and skips the render.
 *
 * Shared pages stay fresh for 60s, matching the homepage revalidate. Entity
 * pages can be a few minutes stale at the edge; browsers only keep them for
 * the shorter max-age. `caches.default` does not refresh in the background, so
 * these headers use a real freshness lifetime and no stale-while-revalidate.
 * s-maxage would also disable that directive if Workers Caching were turned
 * back on.
 */

const SHARED_EXACT_PATHS = new Set([
  ...RANKING_PATHS,
  "/relays",
  "/relays/health",
  "/relays/popular",
  "/methodology",
  "/stats",
  "/search",
]);

const ENTITY_PREFIXES = ["/notes/", "/profiles/", "/hashtags/", "/domains/", "/relays/"];

type CacheOutcome =
  | "hit"
  | "miss_first_visit"
  | "miss_stored"
  | "miss_partial"
  | "miss_oversize"
  | "miss_uncacheable"
  | "bypass_request"
  | "miss_buffer_busy"
  | "bypass_personal"
  | "bypass_flight"
  | "unavailable"
  | "error";
type StreamStage =
  | "render_started"
  | "origin_headers"
  | "first_byte"
  | "body_complete"
  | "client_disconnected"
  | "body_error"
  | "cache_written";
type ReportOutcome = {
  (outcome: CacheOutcome, failure?: SectionFailure): void;
  stage?: (stage: StreamStage) => void;
};

export function sampleDocumentCache(request: Request, url: URL): ReportOutcome | undefined {
  if (request.method !== "GET" || Math.random() >= 0.01 || !cacheControlFor(url.pathname)) return;
  const route =
    ENTITY_PREFIXES.find((prefix) => url.pathname.startsWith(prefix))?.slice(1, -1) ??
    (url.pathname === "/search" ? "search" : "shared");
  const rawTab = url.searchParams.get("tab") ?? undefined;
  const tab =
    route === "profiles"
      ? parseProfileActivityTab(rawTab ?? url.searchParams.get("activity") ?? undefined)
      : route === "search"
        ? isSearchTab(rawTab)
          ? rawTab
          : "all"
        : undefined;
  const mode = request.headers.get("rsc") === "1" ? "rsc" : "html";
  const surface = /^\/hashtags\/[^/]+\/notes\/?$/.test(url.pathname)
    ? { surface: "hashtag_notes" }
    : {};
  const started = Date.now();
  const report: ReportOutcome = (outcome, failure) =>
    console.log({ message: "document_cache", route, ...surface, tab, mode, outcome, ...failure });
  report.stage = (stage) =>
    console.log({
      message: "document_stream",
      route,
      ...surface,
      tab,
      mode,
      stage,
      elapsedMs: Date.now() - started,
    });
  return report;
}

/** Browser and edge share 60s. A longer edge TTL would outlive the page data. */
export const PUBLIC_EDGE_CACHE_CONTROL = "public, max-age=60, s-maxage=60";

/**
 * Edge keeps an entity for 10 minutes. Browsers recheck after a minute, so a
 * bad first paint is not stuck on the device for the whole edge lifetime.
 */
export const ENTITY_EDGE_CACHE_CONTROL = "public, max-age=60, s-maxage=600";

/**
 * The live entity response, before we know the body rendered cleanly.
 * The stored copy uses {@link ENTITY_EDGE_CACHE_CONTROL} only when it did.
 * A failed section must not be pinned for later visitors.
 */
const LIVE_ENTITY_CACHE_CONTROL = "private, no-store";

/** Set on the origin response to skip the document cache without reading the body. */
export const SECTION_ERROR_RESPONSE_HEADER = "x-nm-section-error";

/**
 * Next document and RSC requests share a URL. `RSC` and `Next-Router-Prefetch`
 * change the payload. `Next-Router-State-Tree` does not: omitting it returns a
 * full RSC payload, so it is not part of the key. Neither is
 * `Next-Router-Segment-Prefetch` (the Worker strips it and the server falls
 * back to a broader prefetch that can be shared).
 */
const DOCUMENT_VARY = ["RSC", "Next-Router-Prefetch"];

const VARY_DROPPED = new Set(["next-router-state-tree", "next-router-segment-prefetch"]);
const SHARED_VARY = new Set(["accept-encoding", "rsc", "next-router-prefetch", ...VARY_DROPPED]);
const NONSHAREABLE =
  /(?:^|,)\s*(?:private|no-store|no-cache|must-revalidate|proxy-revalidate)(?:\s*(?:=|,|$))/i;

/** Above this, the document is streamed to the visitor and not stored. */
const DEFAULT_MAX_CACHE_BYTES = 2_000_000;
let activeDocumentBuffers = 0;

const ROUTER_HEADERS_STRIPPED = ["next-router-state-tree", "next-router-segment-prefetch"];
const ENTITY_DOCUMENT_PATH = /^\/(?:profiles|notes)\/[^/]+\/?$/;
/** The shared body cache is checked even when an isolate has never seen this URL. */
export class RecentEntityVisits {
  private entries = new Map<string, number>();
  has(key: string) {
    return (this.entries.get(key) ?? 0) > Date.now();
  }
  record(key: string) {
    if (key.length > 1024) return;
    this.entries.delete(key);
    if (this.entries.size >= 2048) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, Date.now() + 600_000);
  }
}

export type DocumentCache = {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
};

/** Next validates the flight URL against the original router headers. */
export function isNoteOrProfileFlight(request: Request, pathname: string): boolean {
  return (
    request.method === "GET" &&
    request.headers.get("rsc") === "1" &&
    ENTITY_DOCUMENT_PATH.test(pathname)
  );
}

export function cacheControlFor(pathname: string): string | null {
  if (pathname === "/relays/manager") return null;
  if (SHARED_EXACT_PATHS.has(pathname) || pathname.startsWith("/stats/")) {
    return PUBLIC_EDGE_CACHE_CONTROL;
  }
  if (ENTITY_PREFIXES.some((prefix) => pathname.startsWith(prefix))) {
    return ENTITY_EDGE_CACHE_CONTROL;
  }
  return null;
}

/**
 * A cookie can still change this response: language, viewer, or the hidden
 * 30-day window. The edge cache does not vary on the raw Cookie header —
 * unrelated cookies would never hit. Requests that would redirect miss the
 * cache and fall through. Vary stays on the response so a browser does not
 * reuse the document after one of those cookies appears.
 */
function variesOnCookie(url: URL): boolean {
  if (RANKING_PATHS.has(url.pathname)) return true;
  if (url.pathname === "/search") return !url.searchParams.has("lang");
  return false;
}

function readCookie(header: string | null, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() !== name) continue;
    const value = part.slice(separator + 1).trim();
    return value.length > 0 ? value : undefined;
  }
  return undefined;
}

function routeParams(url: URL): RouteSearchParams {
  const params: RouteSearchParams = {};
  url.searchParams.forEach((value, key) => {
    params[key] = value;
  });
  return params;
}

/**
 * Saved 7d/30d, or a rejected 30d, would send this ranking somewhere else.
 * `nm_window` is missing and the last range can still come from Referer, so
 * that case is not cached.
 */
function wouldRedirectDiscoveryWindow(url: URL, cookieHeader: string | null): boolean {
  if (!RANKING_PATHS.has(url.pathname)) return false;
  const params = routeParams(url);
  const preference = readCookie(cookieHeader, DISCOVERY_WINDOW_PREFERENCE_COOKIE);
  const monthHidden = readCookie(cookieHeader, DISCOVERY_30D_HIDDEN_COOKIE) === "1";
  const savedPrevious = readCookie(cookieHeader, DISCOVERY_LAST_WINDOW_COOKIE);
  const previous = savedPrevious === "7d" ? "7d" : "24h";
  const windowParam = params.window;
  const explicitWindow = isStatsWindow(typeof windowParam === "string" ? windowParam : undefined);

  if (
    preference === "30d" &&
    monthHidden &&
    !explicitWindow &&
    savedPrevious !== "24h" &&
    savedPrevious !== "7d"
  ) {
    return true;
  }

  if (discoveryWindowPreferenceHref(url.pathname, params, preference, monthHidden, previous)) {
    return true;
  }
  return readStatsWindow(params) === "30d" && monthHidden;
}

/**
 * True when middleware or the page would redirect this URL onto `lang` /
 * `viewer`. Serving a cached 200 here would skip that redirect.
 */
function wouldRedirectPersonalized(url: URL, cookieHeader: string | null): boolean {
  const path = url.pathname;
  if (!RANKING_PATHS.has(path) && path !== "/search") return false;
  const params = routeParams(url);
  const lang = readCookie(cookieHeader, LANGUAGE_COOKIE);
  const viewer = readCookie(cookieHeader, VIEWER_COOKIE);
  if (path === "/search") {
    return resolveLanguagePreference(path, params, lang).redirectTo !== undefined;
  }
  if (VIEWER_ONLY_PATHS.has(path)) {
    return resolveViewerPreference(path, params, viewer).redirectTo !== undefined;
  }
  return resolveRankingPreference(path, params, lang, viewer).redirectTo !== undefined;
}

function hasResponseNonce(response: Response) {
  return ["content-security-policy", "content-security-policy-report-only"].some((name) =>
    /'nonce-/i.test(response.headers.get(name) ?? "")
  );
}

export function publicEdgeCacheHeaders(url: URL, response: Response): Headers | null {
  const cacheControl = cacheControlFor(url.pathname);
  if (!cacheControl) return null;
  if (response.status !== 200) return null;
  // Keep the origin's private/freshness policies and per-response CSP intact.
  if (response.headers.has("set-cookie") || response.headers.has("www-authenticate")) return null;
  if (
    [
      "cache-control",
      "cdn-cache-control",
      "cloudflare-cdn-cache-control",
      "surrogate-control",
    ].some((name) => {
      const value = response.headers.get(name) ?? "";
      return (
        NONSHAREABLE.test(value) || /(?:^|,)\s*(?:s-maxage|max-age)\s*=\s*"?0(?:\D|$)/i.test(value)
      );
    })
  )
    return null;
  if (hasResponseNonce(response)) return null;
  if (
    (response.headers.get("vary") ?? "")
      .split(",")
      .some((field) => field.trim() && !SHARED_VARY.has(field.trim().toLowerCase()))
  )
    return null;

  const headers = new Headers(response.headers);
  headers.set("Cache-Control", cacheControl);

  const vary = new Set(
    (headers.get("Vary") ?? "")
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0 && !VARY_DROPPED.has(part.toLowerCase()))
  );
  for (const name of DOCUMENT_VARY) vary.add(name);
  if (variesOnCookie(url)) vary.add("Cookie");
  headers.set("Vary", [...vary].join(", "));
  return headers;
}

/**
 * Apply document cache headers. Does not read the body.
 * A failed section is signaled with {@link SECTION_ERROR_RESPONSE_HEADER}
 * or, from a server component, via {@link takeSectionError}.
 */
export function applyPublicEdgeCache(url: URL, response: Response): Response {
  const headers = publicEdgeCacheHeaders(url, response);
  if (!headers) {
    if (!cacheControlFor(url.pathname) || !hasResponseNonce(response)) return response;
    const privateHeaders = new Headers(response.headers);
    privateHeaders.set("cache-control", LIVE_ENTITY_CACHE_CONTROL);
    privateHeaders.set("cdn-cache-control", "no-store");
    privateHeaders.set("cloudflare-cdn-cache-control", "no-store");
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: privateHeaders,
    });
  }

  const sectionFailed = response.headers.get(SECTION_ERROR_RESPONSE_HEADER) === "1";
  headers.delete(SECTION_ERROR_RESPONSE_HEADER);
  if (sectionFailed) headers.set("Cache-Control", "private, no-store");

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Cache key for one document variant. The state tree is intentionally absent. */
export function documentCacheRequest(request: Request, cacheVersion?: string): Request {
  const url = new URL(request.url);
  url.hash = "";
  // These documents contain build-specific pagination actions and router
  // state. A new deployment must render its own copy.
  if (cacheVersion) {
    url.searchParams.set("__nm_worker_version", cacheVersion);
    url.searchParams.set("__nm_document_policy", "2");
  }
  url.searchParams.set("__nm_rsc", request.headers.get("rsc") ?? "");
  url.searchParams.set("__nm_prefetch", request.headers.get("next-router-prefetch") ?? "");
  const nextUrl = request.headers.get("next-url");
  if (nextUrl) url.searchParams.set("__nm_nexturl", nextUrl);
  // The selector hides 30d after the index rejects it. Same URL, different HTML.
  if (
    RANKING_PATHS.has(url.pathname) &&
    readCookie(request.headers.get("cookie"), DISCOVERY_30D_HIDDEN_COOKIE) === "1"
  ) {
    url.searchParams.set("__nm_no30d", "1");
  }
  return new Request(url.toString(), { method: "GET" });
}

function originRequest(request: Request, requestId: string): Request {
  const headers = new Headers(request.headers);
  for (const name of ROUTER_HEADERS_STRIPPED) headers.delete(name);
  headers.set(SECTION_ERROR_REQUEST_HEADER, requestId);
  return new Request(request, { headers, signal: request.signal });
}

// A render can ignore the request signal before returning headers. Settle the
// caller on disconnect and dispose of any body the renderer produces later.
function renderUntilDisconnect(request: Request, origin: (request: Request) => Promise<Response>) {
  const { signal } = request;
  signal.throwIfAborted();
  return new Promise<Response>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    const render = async () => {
      try {
        const response = await origin(request);
        if (signal.aborted) {
          void response.body?.cancel(signal.reason).catch(() => undefined);
        } else {
          resolve(response);
        }
      } catch (error) {
        reject(error);
      } finally {
        signal.removeEventListener("abort", abort);
      }
    };
    void render();
  });
}

function isStoredDocument(response: Response): boolean {
  const cacheControl = response.headers.get("Cache-Control");
  return cacheControl === PUBLIC_EDGE_CACHE_CONTROL || cacheControl === ENTITY_EDGE_CACHE_CONTROL;
}

async function storeDocument(
  cache: DocumentCache,
  key: Request,
  headers: Headers,
  statusText: string,
  bytes: ArrayBuffer
): Promise<void> {
  const stored = new Headers(headers);
  stored.delete("transfer-encoding");
  stored.set("content-length", String(bytes.byteLength));
  await cache.put(
    key,
    new Response(bytes, {
      status: 200,
      statusText,
      headers: stored,
    })
  );
}

/**
 * Serve a public GET from the document cache, or render and store it.
 * Returns null when this request must hit the origin through the normal
 * Worker path (personal redirect, video preview, non-document, non-GET).
 */
export async function respondWithPublicEdgeCache(input: {
  request: Request;
  cache: DocumentCache | null;
  origin: (request: Request) => Promise<Response>;
  waitUntil: (promise: Promise<unknown>) => void;
  report?: ReportOutcome;
  maxCacheBytes?: number;
  cacheVersion?: string;
  recentVisits?: RecentEntityVisits;
  repeatSearch?: boolean;
}): Promise<Response | null> {
  const { request, cache, origin, waitUntil, cacheVersion, report } = input;
  if (request.method !== "GET") return null;
  const url = new URL(request.url);
  if (url.pathname === "/video-frame") return null;
  const policy = cacheControlFor(url.pathname);
  if (!policy) return null;
  const cookieHeader = request.headers.get("cookie");
  if (
    wouldRedirectPersonalized(url, cookieHeader) ||
    wouldRedirectDiscoveryWindow(url, cookieHeader)
  ) {
    report?.("bypass_personal");
    return null;
  }

  const key = documentCacheRequest(request, cacheVersion);
  let firstVisit = false;
  if (cache) {
    try {
      const hit = await cache.match(key);
      if (hit) {
        report?.("hit");
        return hit;
      }
    } catch {
      // The page still renders. A cache read is not required to answer.
    }
    if (input.recentVisits && (policy === ENTITY_EDGE_CACHE_CONTROL || input.repeatSearch)) {
      firstVisit = !input.recentVisits.has(key.url);
    }
  }

  const requestId = crypto.randomUUID();
  let originResponse: Response;
  try {
    request.signal.throwIfAborted();
    report?.stage?.("render_started");
    originResponse = await renderUntilDisconnect(originRequest(request, requestId), origin);
    report?.stage?.("origin_headers");
  } catch (error) {
    takeSectionError(requestId);
    if (request.signal.aborted) {
      report?.stage?.("client_disconnected");
      return new Response(null, { status: 499, headers: { "cache-control": "no-store" } });
    }
    report?.("error");
    throw error;
  }

  const prepared = applyPublicEdgeCache(url, originResponse);
  if (!cache || !isStoredDocument(prepared)) {
    const failed = takeSectionError(requestId);
    if (!cache) report?.("unavailable");
    else if (originResponse.headers.get(SECTION_ERROR_RESPONSE_HEADER) === "1") {
      report?.("miss_partial", failed ?? { section: "response_header", category: "unknown" });
    } else report?.("miss_uncacheable");
    return prepared;
  }

  const maxCacheBytes = input.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES;
  const clientHeaders = new Headers(prepared.headers);
  clientHeaders.set("Cache-Control", LIVE_ENTITY_CACHE_CONTROL);
  let collect = !firstVisit && activeDocumentBuffers < 4;
  if (collect) activeDocumentBuffers++;
  const release = () => {
    if (!collect) return;
    collect = false;
    activeDocumentBuffers--;
  };

  const remember = async (size: number, chunks: Uint8Array[] | null) => {
    const failed = takeSectionError(requestId);
    if (failed) {
      report?.("miss_partial", failed);
      return;
    }
    if (size > maxCacheBytes) {
      report?.("miss_oversize");
      return;
    }
    if (firstVisit) {
      input.recentVisits?.record(key.url);
      report?.("miss_first_visit");
      return;
    }
    if (!collect) {
      report?.("miss_buffer_busy");
      return;
    }
    const bytes = new ArrayBuffer(size);
    const target = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks ?? []) {
      target.set(chunk, offset);
      offset += chunk.byteLength;
    }
    await storeDocument(cache, key, prepared.headers, prepared.statusText, bytes);
    report?.stage?.("cache_written");
    report?.("miss_stored");
  };

  if (!prepared.body) {
    waitUntil(
      remember(0, null)
        .catch(() => report?.("error"))
        .finally(release)
    );
    return new Response(null, {
      status: prepared.status,
      statusText: prepared.statusText,
      headers: clientHeaders,
    });
  }

  // Pull from the origin only while a reader wants data. A disconnected
  // reader must never keep the render alive via a background cache write.
  const reader = prepared.body.getReader();
  let chunks: Uint8Array[] | null = collect ? [] : [];
  let total = 0;
  let finished = false;
  const signal = request.signal;
  let output: ReadableStreamDefaultController<Uint8Array>;
  const finish = () => {
    finished = true;
    signal.removeEventListener("abort", onAbort);
  };
  const cancel = (reason: unknown) => {
    if (finished) return;
    finish();
    chunks = null;
    release();
    takeSectionError(requestId);
    report?.stage?.("client_disconnected");
    void reader.cancel(reason).catch(() => undefined);
  };
  const onAbort = () => {
    output.error(signal.reason);
    cancel(signal.reason);
  };
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        output = controller;
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      },
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (finished) return;
          if (!done) {
            if (total === 0 && value.byteLength) report?.stage?.("first_byte");
            total += value.byteLength;
            if (total > maxCacheBytes || (chunks?.length ?? 0) >= 1024) {
              chunks = null;
              release();
            }
            if (chunks && value.byteLength) chunks.push(value.slice());
            controller.enqueue(value);
            return;
          }
          finish();
          controller.close();
          report?.stage?.("body_complete");
          // Only a completed response is eligible for background work.
          waitUntil(
            remember(total, chunks)
              .catch(() => report?.("error"))
              .finally(release)
          );
          chunks = null;
        } catch (error) {
          if (finished) return;
          finish();
          chunks = null;
          release();
          takeSectionError(requestId);
          report?.stage?.("body_error");
          controller.error(error);
        }
      },
      cancel,
    },
    { highWaterMark: 0 }
  );

  return new Response(body, {
    status: prepared.status,
    statusText: prepared.statusText,
    headers: clientHeaders,
  });
}

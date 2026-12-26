import type { z } from "zod";

import { ApiError, isAbortError, isApiTimeoutError } from "@/lib/api/errors";
import {
  forwardableClientIp,
  standaloneVisitor,
  visitorForwardHeaders,
} from "@/lib/api/search-suggest-params";
import {
  buildLkgKey,
  isLkgCacheClass,
  admitsSharedQuery,
  readFreshMemory,
  markStaleDataServed,
  readLastKnownGood,
  storeLastKnownGood,
} from "@/lib/api/last-known-good";
import { missingEntityKey, recentlyMissing, rememberMissing } from "@/lib/api/public-not-found";
import { publicRenderSignal } from "@/lib/security/public-render-signal";
import { appConfig } from "@/lib/config";
import { CACHE_REVALIDATE_SECONDS, type CacheClass } from "@/lib/caching/policies";
import { softParseApiPayload } from "@/lib/api/schemas/parse";
import { captureApiError, isExpectedApiStatus, normalizeApiPath } from "@/lib/telemetry/sentry";
import { traceApiCall } from "@/lib/telemetry/trace";
import type { ApiErrorBody, ApiErrorDetails } from "@/lib/types/api";

export { ApiError, isApiError, isApiTimeoutError } from "@/lib/api/errors";

function initHeader(headers: HeadersInit | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    return headers.get(lower) ?? undefined;
  }
  if (Array.isArray(headers)) {
    const found = headers.find(([key]) => key.toLowerCase() === lower);
    return found?.[1];
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower && typeof value === "string") return value;
  }
  return undefined;
}

// The API limits by client address. Server renders must send the visitor,
// because Cloudflare otherwise stamps every worker subrequest with one
// shared address and the whole site shares a single rate-limit bucket.
async function visitorRateLimitHeaders(
  explicit: HeadersInit | undefined
): Promise<Record<string, string>> {
  if (initHeader(explicit, "cf-connecting-ip") || initHeader(explicit, "x-forwarded-for")) {
    return {};
  }
  if (typeof window !== "undefined") return {};
  try {
    const { headers } = await import("next/headers");
    const incoming = await headers();
    const ip =
      process.env.NOSTRMASH_STANDALONE === "1"
        ? standaloneVisitor(incoming)
        : forwardableClientIp(
            incoming.get("cf-connecting-ip") ?? incoming.get("x-forwarded-for")?.split(",")[0] ?? ""
          );
    if (!ip) return {};
    return visitorForwardHeaders(ip);
  } catch (error) {
    // Static pages have no visitor. Swallowing the dynamic-usage bailout
    // keeps this fetch from forcing every page to render dynamically.
    if (!isRequestHeadersUnavailable(error)) throw error;
    return {};
  }
}

// These two anonymous note bundles share an upstream per-visitor bucket.
const noteBundlePath = /^\/api\/v1\/(?:threads\/[^/]+|notes\/[^/]+\/summary)$/;
const noteRetryUntil = new Map<string, number>();
const maxNoteCooldowns = 2048;

function rememberNoteCooldown(visitor: string, retryAfter: string | null, now: number) {
  if (!retryAfter) return;
  const until = /^\d+$/.test(retryAfter)
    ? now + Number(retryAfter) * 1000
    : /^[A-Z][a-z]{2}, /.test(retryAfter)
      ? Date.parse(retryAfter)
      : NaN;
  if (!Number.isFinite(until) || until <= now || until <= (noteRetryUntil.get(visitor) ?? 0))
    return;
  noteRetryUntil.delete(visitor);
  if (noteRetryUntil.size >= maxNoteCooldowns) {
    const oldest = noteRetryUntil.keys().next().value;
    if (oldest !== undefined) noteRetryUntil.delete(oldest);
  }
  noteRetryUntil.set(visitor, until);
}

function isRequestHeadersUnavailable(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const digest = "digest" in error ? String((error as { digest?: unknown }).digest) : "";
  if (digest.includes("DYNAMIC_SERVER_USAGE") || digest.includes("NEXT_")) return true;
  const message = error.message.toLowerCase();
  return (
    message.includes("dynamic server usage") ||
    message.includes("outside a request scope") ||
    message.includes("headers") ||
    message.includes("requestasyncstorage") ||
    message.includes("invariant")
  );
}

export { getStaleDataNotice } from "@/lib/api/last-known-good";

/** Light sampling/dedupe so a flapping upstream does not flood Sentry. */
const recentApiErrorKeys = new Map<string, number>();
const API_ERROR_DEDUP_MS = 60_000;
/** Report at most ~10% of unexpected upstream failures per route/status. */
const API_ERROR_SAMPLE_RATE = 0.1;

function shouldReportApiError(key: string): boolean {
  const now = Date.now();
  const last = recentApiErrorKeys.get(key) ?? 0;
  if (now - last < API_ERROR_DEDUP_MS) return false;
  if (Math.random() > API_ERROR_SAMPLE_RATE) return false;
  recentApiErrorKeys.set(key, now);
  if (recentApiErrorKeys.size > 200) {
    for (const [entryKey, seenAt] of recentApiErrorKeys) {
      if (now - seenAt > API_ERROR_DEDUP_MS) recentApiErrorKeys.delete(entryKey);
    }
  }
  return true;
}

function reportUpstreamFailure(error: unknown, path: string, requestId?: string) {
  const status =
    error instanceof ApiError ? error.status : isApiTimeoutError(error) ? 408 : undefined;

  // Page loaders handle these outcomes. Record them without opening an issue per request.
  if (
    error instanceof ApiError &&
    (isExpectedApiStatus(error.status) || error.isLookupUnavailable)
  ) {
    captureApiError(error, { path, requestId, kind: "expected" });
    return;
  }

  const route = normalizeApiPath(path);
  const key = `${route}:${status ?? "network"}`;
  if (!shouldReportApiError(key)) return;

  const isTimeout = isApiTimeoutError(error);
  captureApiError(error, {
    path: route,
    requestId,
    kind: isTimeout ? "timeout" : "upstream",
    level: isTimeout || (typeof status === "number" && status < 500) ? "warning" : "error",
  });
}

function createOutboundRequestId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // fall through
  }
  return `nm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Bound upstream waits so SSR pages cannot hang indefinitely when the API is slow. */
const DEFAULT_TIMEOUT_MS: Record<CacheClass, number> = {
  static: 12_000,
  shortTtl: 8_000,
  requestTime: 10_000,
};

/** Backoffs between retries of subrequests that hit a Cloudflare challenge. */
const CHALLENGE_RETRY_DELAYS_MS = [150, 400];

/**
 * Bot Fight Mode intermittently issues managed challenges to this worker's
 * own API subrequests (it scores Workers egress as bot traffic and cannot be
 * skipped by custom WAF rules on the free plan). A challenge page is not a
 * real API 403.
 */
function isEdgeChallengeResponse(response: Response): boolean {
  return response.status === 403 && response.headers.get("cf-mitigated") === "challenge";
}

function buildApiUrl(path: string, query?: URLSearchParams): string {
  const base = appConfig.apiBaseUrl.endsWith("/")
    ? appConfig.apiBaseUrl.slice(0, -1)
    : appConfig.apiBaseUrl;
  const suffix = path.startsWith("/") ? path : `/${path}`;
  const url = new URL(`${base}${suffix}`);
  if (query) {
    url.search = query.toString();
  }
  return url.toString();
}

function formatErrorDetails(details: ApiErrorDetails): string {
  const message = typeof details.message === "string" ? details.message : undefined;
  const code = typeof details.code === "string" ? details.code : undefined;
  // Keep request_id on ApiError.requestId for Sentry — never embed it in the
  // human-facing message string (it was leaking into ErrorPanels).
  return message ?? code ?? "Unknown API error";
}

function formatErrorValue(
  value: ApiErrorBody["error"] | ApiErrorBody["message"]
): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (value && typeof value === "object") {
    return formatErrorDetails(value);
  }
  return undefined;
}

function parseErrorMessage(body: ApiErrorBody | undefined, statusText: string): string {
  if (!body) {
    return statusText || "Unknown API error";
  }
  const message =
    formatErrorValue(body.message) ?? formatErrorValue(body.error) ?? body.code ?? statusText;
  return message || "Unknown API error";
}

function normalizeErrorText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function combineAbortSignals(signals: AbortSignal[]): AbortSignal {
  const active = signals.filter((signal) => signal != null);
  if (active.length === 0) {
    return new AbortController().signal;
  }
  if (active.length === 1) {
    return active[0]!;
  }
  const AbortSignalAny = (
    AbortSignal as typeof AbortSignal & {
      any?: (signals: AbortSignal[]) => AbortSignal;
    }
  ).any;
  if (typeof AbortSignalAny === "function") {
    return AbortSignalAny(active);
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  for (const signal of active) {
    if (signal.aborted) {
      controller.abort();
      break;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }
  return controller.signal;
}

export async function fetchApiJson<T>(
  path: string,
  options?: {
    query?: Record<string, string | number | undefined>;
    cacheClass?: CacheClass;
    timeoutMs?: number;
    init?: RequestInit;
    schema?: z.ZodTypeAny;
    sensitive?: boolean;
    fetcher?: (url: string, init: RequestInit) => Promise<Response>;
  }
): Promise<T> {
  const renderSignal = publicRenderSignal();
  renderSignal?.throwIfAborted();
  options?.init?.signal?.throwIfAborted();
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(options?.query ?? {})) {
    if (value !== undefined && value !== "") {
      query.set(key, String(value));
    }
  }

  const missingKey =
    !options?.sensitive && !options?.init && !options?.fetcher
      ? missingEntityKey(path, query)
      : undefined;
  if (missingKey && recentlyMissing(missingKey)) {
    throw new ApiError({
      status: 404,
      code: "not_found",
      message: "API 404: Entity not found.",
      path,
    });
  }

  const requestedCacheClass = options?.cacheClass ?? "requestTime";
  // Custom transports and init options can select another principal or representation.
  const cacheClass =
    !options?.sensitive && !options?.init && !options?.fetcher && admitsSharedQuery(path, query)
      ? requestedCacheClass
      : "requestTime";
  const lkgKey = isLkgCacheClass(cacheClass) ? buildLkgKey(path, query) : null;
  const parsePayload = (json: unknown): T =>
    options?.schema ? (softParseApiPayload(options.schema, json, `api:${path}`) as T) : (json as T);
  const ttl = CACHE_REVALIDATE_SECONDS[cacheClass];
  if (lkgKey && ttl) {
    const fresh = readFreshMemory(lkgKey, ttl * 1000);
    if (fresh) return parsePayload(fresh.payload);
  }
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS[cacheClass];
  const timeoutSignal =
    typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(timeoutMs)
      : (() => {
          const controller = new AbortController();
          setTimeout(() => controller.abort(), timeoutMs);
          return controller.signal;
        })();
  const signal = combineAbortSignals(
    [timeoutSignal, options?.init?.signal, renderSignal].filter((value): value is AbortSignal =>
      Boolean(value)
    )
  );

  const outboundRequestId = createOutboundRequestId();
  async function tryServeLastKnownGood(error: unknown): Promise<T> {
    if (!lkgKey) throw error;
    const entry = await readLastKnownGood(lkgKey);
    if (!entry) throw error;
    markStaleDataServed();
    return parsePayload(entry.payload);
  }

  const performFetch = async () => {
    signal.throwIfAborted();
    const forwarded = await visitorRateLimitHeaders(options?.init?.headers);
    signal.throwIfAborted();
    const visitor =
      !options?.sensitive && noteBundlePath.test(path)
        ? (forwarded["CF-Connecting-IP"] ??
          initHeader(options?.init?.headers, "cf-connecting-ip") ??
          initHeader(options?.init?.headers, "x-forwarded-for")?.split(",")[0]?.trim())
        : undefined;
    if (visitor) {
      const until = noteRetryUntil.get(visitor);
      if (until !== undefined) {
        const remaining = until - Date.now();
        if (remaining > 0)
          throw new ApiError({
            status: 429,
            message: "Note reads are rate limited",
            path,
            retryAfter: String(Math.ceil(remaining / 1000)),
          });
        noteRetryUntil.delete(visitor);
      }
    }
    const request = () =>
      (options?.fetcher ?? fetch)(buildApiUrl(path, query), {
        method: "GET",
        ...options?.init,
        cache: "no-store",
        next: { revalidate: 0 },
        signal,
        // workerd supports manual redirects. Reject them before using the response.
        ...(options?.sensitive ? { redirect: "manual" } : {}),
        headers: {
          Accept: "application/json",
          "X-Request-Id": outboundRequestId,
          ...(typeof window === "undefined" && query.get("lookup_status") === "explicit"
            ? { "X-NostrMash-Client": "web" }
            : {}),
          ...forwarded,
          ...Object.fromEntries(new Headers(options?.init?.headers)),
        },
      });
    const result = await (options?.sensitive ? request() : traceApiCall(`api:${path}`, request));
    if (visitor && result.status === 429)
      rememberNoteCooldown(visitor, result.headers.get("retry-after"), Date.now());
    return result;
  };

  let response: Response;
  try {
    response = await performFetch();
    // Cloudflare Bot Fight Mode scores each of this worker's subrequests
    // independently, so a challenged response is usually followed by a clean
    // one. Retry briefly before falling through to LKG — per-entity paths
    // (like hashtag notes) have no LKG entry, so without the retry a single
    // challenge fails the whole section render.
    for (const delayMs of CHALLENGE_RETRY_DELAYS_MS) {
      if (options?.sensitive || !isEdgeChallengeResponse(response)) break;
      try {
        await response.body?.cancel();
      } catch {
        // ignore; the challenge body is small either way
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      response = await performFetch();
    }
  } catch (error) {
    if (renderSignal?.aborted || options?.init?.signal?.aborted) throw error;
    if (isAbortError(error)) {
      const timeoutError = new Error(`API request timed out after ${timeoutMs}ms: ${path}`);
      if (!options?.sensitive) reportUpstreamFailure(timeoutError, path, outboundRequestId);
      return tryServeLastKnownGood(timeoutError);
    }
    if (!options?.sensitive) reportUpstreamFailure(error, path, outboundRequestId);
    return tryServeLastKnownGood(error);
  }

  if (options?.sensitive && response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new Error("Sensitive API request received an unexpected redirect");
  }

  if (!response.ok) {
    if (options?.sensitive && response.status === 403) {
      const ray = response.headers.get("cf-ray");
      // Forward opaque correlation metadata only. The upstream may return
      // HTML for challenges and policy denials.
      await response.body?.cancel().catch(() => undefined);
      throw new ApiError({
        status: 403,
        path,
        message: "The upstream relay API denied the request",
        code: isEdgeChallengeResponse(response) ? "upstream_challenged" : "upstream_error",
        upstreamRay: ray && /^[a-f0-9]{16}-[a-z]{3}$/i.test(ray) ? ray : undefined,
      });
    }
    let errorBody: ApiErrorBody | undefined;
    let errorText = "";
    try {
      const contentType = response.headers.get("content-type") ?? "";
      if (contentType.includes("application/json")) {
        errorBody = (await response.json()) as ApiErrorBody;
      } else {
        errorText = normalizeErrorText(await response.text());
      }
    } catch {
      errorBody = undefined;
    }

    const message = parseErrorMessage(errorBody, response.statusText);
    const details = errorText ? ` (${errorText.slice(0, 240)})` : "";
    // Only the explicit, non-cacheable native profile summary can attest
    // this lookup. Never reuse a header from another route or representation.
    const completedProfile =
      response.status === 404 &&
      !response.redirected &&
      !options?.sensitive &&
      !options?.init &&
      !options?.fetcher &&
      /^[/]api[/]v1[/]users[/][0-9a-f]{64}[/]summary$/.test(path) &&
      query.get("lookup_status") === "explicit" &&
      (response.headers.get("cache-control") ?? "")
        .split(",")
        .some((value) => value.trim().toLowerCase() === "no-store") &&
      response.headers.get("x-nostrmash-lookup-evidence") === "completed-profile";
    const apiError = ApiError.fromResponse(
      response.status,
      response.statusText,
      path,
      errorBody,
      response.headers.get("x-request-id") ?? outboundRequestId,
      `${message}${details}`,
      response.headers.get("retry-after") ?? undefined,
      completedProfile ? "completed-profile" : undefined
    );
    if (
      missingKey &&
      apiError.isNotFound &&
      apiError.code === "not_found" &&
      !response.headers.has("set-cookie") &&
      (response.headers.get("vary") ?? "")
        .split(",")
        .every((name) => ["", "accept", "accept-encoding"].includes(name.trim().toLowerCase())) &&
      !/(?:private|no-store|no-cache)/i.test(response.headers.get("cache-control") ?? "")
    )
      rememberMissing(missingKey);

    if (!options?.sensitive)
      reportUpstreamFailure(apiError, path, apiError.requestId ?? outboundRequestId);

    // Serve LKG for transient upstream failures (including challenges that
    // survived the retry loop above); keep throwing for client/auth errors.
    if (apiError.status === 429 || apiError.status >= 500 || isEdgeChallengeResponse(response)) {
      return tryServeLastKnownGood(apiError);
    }
    throw apiError;
  }

  const json = (await response.json()) as T;
  const forbidsSharing =
    response.headers.has("set-cookie") ||
    /(?:^|,)\s*(?:private|no-store|no-cache|must-revalidate|proxy-revalidate)\b/i.test(
      response.headers.get("cache-control") ?? ""
    ) ||
    (response.headers.get("vary") ?? "")
      .split(",")
      .some((header) => !["", "accept", "accept-encoding"].includes(header.trim().toLowerCase()));
  if (lkgKey && !forbidsSharing) {
    const control = response.headers.get("cache-control") ?? "";
    const maxAge =
      /(?:^|,)\s*s-maxage="?([0-9]+)/i.exec(control) ??
      /(?:^|,)\s*max-age="?([0-9]+)/i.exec(control);
    const remaining = maxAge
      ? Math.max(0, Number(maxAge[1]) - Number(response.headers.get("age") ?? 0)) * 1000
      : undefined;
    if (remaining === undefined || remaining > 0) await storeLastKnownGood(lkgKey, json, remaining);
  }
  return parsePayload(json);
}

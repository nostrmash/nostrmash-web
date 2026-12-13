import { PROFILE_ACTIVITY_TABS } from "@/lib/profile/activity-tabs";
import { isStatsSeriesMetric } from "@/lib/stats/series-metrics";
import { isSharedLanguage } from "@/lib/caching/shared-languages";
import { isPublicEntityDocument } from "@/lib/security/public-request-admission";

// The middleware adds a per-request nonce to these navigations. Keep the
// original router request and skip shared cache work before rendering.
export function isNonceDocumentRequest(request: Request, pathname: string): boolean {
  return (
    request.method === "GET" &&
    isPublicEntityDocument(pathname) &&
    !/\.(?:svg|png|jpg|jpeg|gif|webp)$/.test(pathname) &&
    !request.headers.has("rsc") &&
    !request.headers.has("next-router-prefetch") &&
    request.headers.get("purpose") !== "prefetch"
  );
}

/** Unknown variants still render with the original URL, router headers and cookies. */
export function admitsDocument(request: Request, url: URL): boolean {
  if (
    url.href.length > 1024 ||
    [
      "authorization",
      "cookie",
      "next-url",
      "range",
      "if-match",
      "if-none-match",
      "if-modified-since",
      "if-unmodified-since",
      "if-range",
      "purpose",
      "sec-purpose",
    ].some((name) => request.headers.has(name))
  )
    return false;
  for (const header of ["rsc", "next-router-prefetch"]) {
    if (request.headers.has(header) && request.headers.get(header) !== "1") return false;
  }
  const seen = new Set<string>();
  for (const [key, value] of url.searchParams) {
    if (seen.has(key)) return false;
    seen.add(key);
    if (key === "window" && ["24h", "7d", "30d", "all"].includes(value)) continue;
    if (key === "lang" && isSharedLanguage(value)) continue;
    if (key === "series" && url.pathname === "/stats" && isStatsSeriesMetric(value)) continue;
    if (
      key === "tab" &&
      url.pathname.startsWith("/profiles/") &&
      PROFILE_ACTIVITY_TABS.some((tab) => tab.id === value)
    )
      continue;
    return false;
  }
  return true;
}

/** Repeated plain text searches can reuse a short-lived, process-local HTML response. */
export function admitsMemorySearch(request: Request, url: URL): boolean {
  if (request.method !== "GET" || url.pathname !== "/search" || !url.searchParams.has("q"))
    return false;
  if (
    [
      "cookie",
      "authorization",
      "rsc",
      "next-url",
      "next-router-prefetch",
      "next-router-state-tree",
      "next-router-segment-prefetch",
    ].some((header) => request.headers.has(header))
  )
    return false;
  const terms = [...url.searchParams];
  const q = url.searchParams.get("q") ?? "";
  return (
    terms.length === 1 && q === q.trim() && q.length > 0 && q.length <= 64 && url.href.length <= 512
  );
}

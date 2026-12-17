import { isValidHashtag } from "@/lib/hashtags";
import {
  decodeRouteParam,
  isValidEventIdParam,
  isValidPubkeyOrNpubParam,
} from "@/lib/routing/params";

const entityRoute = /^\/(profiles|notes|hashtags)\/([^/]+)(?:\/notes)?\/?$/;
const publicSurface = /^\/(?:profiles\/|notes\/|hashtags\/|search\/?$)/;

export function isPublicRender(path: string) {
  return publicSurface.test(path);
}

export function isPublicEntityDocument(path: string) {
  return entityRoute.test(path) || path === "/search" || path === "/search/";
}

export function publicRequestStatus(method: string, url: URL): 400 | 404 | undefined {
  if ((method !== "GET" && method !== "HEAD") || !isPublicRender(url.pathname)) return;
  const entity = entityRoute.exec(url.pathname);
  if (entity) {
    const [, route, value] = entity;
    if (!value) return 404;
    const param = decodeRouteParam(value);
    const valid =
      route === "profiles"
        ? isValidPubkeyOrNpubParam(param)
        : route === "notes"
          ? isValidEventIdParam(param)
          : isValidHashtag(param);
    if (!valid) return 404;
  }
  for (const [key, value] of url.searchParams) {
    if ((key === "cursor" || key.endsWith("_cursor")) && value.length > 2048) return 400;
  }
  if (url.pathname === "/search" || url.pathname === "/search/") {
    const queries = url.searchParams.getAll("q");
    if (queries.length > 1 || (queries[0]?.trim().length ?? 0) > 1024) return 400;
  }
}

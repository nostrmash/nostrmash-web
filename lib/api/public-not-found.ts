// Canonical index misses can change after ingestion. Keep this table local and brief.
const expires = new Map<string, number>();
const maxEntries = 512;
const ttlMs = 12_000;
const entity =
  /^\/api\/v1\/(?:(?:users\/[a-f0-9]{64}\/summary|profiles\/[a-f0-9]{64}|notes\/[a-f0-9]{64}\/summary|events\/[a-f0-9]{64})|discovery\/hashtags\/[a-z0-9][a-z0-9_-]{0,63})$/;
const profileProjection = new Set([
  "include_report_count=true",
  "include_recent_notes=false",
  "include_display=true",
  "include_rising_profiles=false",
]);
const noteProjection = new Set(["include_activity=false", "include_report_count=true"]);

export function missingEntityKey(path: string, query: URLSearchParams) {
  if (!entity.test(path)) return;
  const projection = path.startsWith("/api/v1/users/")
    ? profileProjection
    : path.startsWith("/api/v1/notes/")
      ? noteProjection
      : undefined;
  let explicit = false;
  for (const [name, value] of query) {
    if (
      name === "lookup_status" &&
      value === "explicit" &&
      !explicit &&
      !path.startsWith("/api/v1/discovery/hashtags/")
    ) {
      explicit = true;
      continue;
    }
    if (!projection?.has(`${name}=${value}`)) return;
  }
  return explicit ? `${path}?lookup_status=explicit` : path;
}

export function recentlyMissing(key: string) {
  const expiry = expires.get(key);
  if (!expiry) return false;
  if (expiry > Date.now()) return true;
  expires.delete(key);
  return false;
}

export function rememberMissing(key: string) {
  expires.delete(key);
  if (expires.size >= maxEntries) {
    const oldest = expires.keys().next().value;
    if (oldest !== undefined) expires.delete(oldest);
  }
  expires.set(key, Date.now() + ttlMs);
}

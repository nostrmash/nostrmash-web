import { isSharedLanguage } from "@/lib/caching/shared-languages";
import { cache } from "react";

import { isStatsSeriesMetric } from "@/lib/stats/series-metrics";
import type { CacheClass } from "@/lib/caching/policies";

export type LkgEntry = {
  payload: unknown;
  storedAt: number;
};

type R2LikeObject = {
  json: () => Promise<unknown>;
};

type R2LikeBucket = {
  get: (key: string) => Promise<R2LikeObject | null>;
  put: (
    key: string,
    value: string,
    options?: { httpMetadata?: { contentType?: string } }
  ) => Promise<unknown>;
};

// Serialized immutable payloads prevent one caller from mutating a later response.
type Slot = { json: string; storedAt: number; persistedAt?: number };
const memoryStore = new Map<string, Slot>();
const pendingWrites = new Set<string>();
const MAX_KEYS = 128;
const MAX_CHARS = 2_000_000;
const MAX_ENTRY_CHARS = 256_000;
const MAX_AGE_MS = 7 * 86400_000;
let chars = 0;

function remember(key: string, entry: LkgEntry, persistedAt?: number) {
  const json = JSON.stringify(entry.payload);
  const old = memoryStore.get(key);
  if (old) {
    chars -= old.json.length;
    memoryStore.delete(key);
  }
  if (!json || json.length > MAX_ENTRY_CHARS) return;
  while (memoryStore.size >= MAX_KEYS || chars + json.length > MAX_CHARS) {
    const oldest = memoryStore.keys().next().value;
    if (oldest === undefined) break;
    chars -= memoryStore.get(oldest)!.json.length;
    memoryStore.delete(oldest);
  }
  const slot = { json, storedAt: entry.storedAt, persistedAt };
  chars += json.length;
  memoryStore.set(key, slot);
  return slot;
}

export function readFreshMemory(key: string, maxAgeMs: number): LkgEntry | null {
  const slot = memoryStore.get(key);
  const age = slot && Date.now() - slot.storedAt;
  if (!slot || age === undefined || age < 0 || age >= maxAgeMs) return null;
  return { payload: JSON.parse(slot.json), storedAt: slot.storedAt };
}

const STALE_NOTICE = "Showing earlier data — refreshing shortly.";

type StaleRegistry = { hit: boolean };

const createStaleRegistry = (): StaleRegistry => ({ hit: false });

/** Request-scoped in RSC; a no-op passthrough under client React / Vitest. */
const getRequestScopedRegistry = cache(createStaleRegistry);

/**
 * Fallback when `React.cache` does not memoize (client bundle / unit tests).
 * Reset via `__resetLkgMemoryForTests`.
 */
let processFallbackRegistry: StaleRegistry | null = null;

function getStaleRegistry(): StaleRegistry {
  const first = getRequestScopedRegistry();
  const second = getRequestScopedRegistry();
  if (first === second) {
    return first;
  }
  if (!processFallbackRegistry) {
    processFallbackRegistry = createStaleRegistry();
  }
  return processFallbackRegistry;
}

export function isLkgCacheClass(cacheClass: CacheClass): boolean {
  return cacheClass === "shortTtl" || cacheClass === "static";
}

/**
 * The small, bounded set of API paths every visitor shares (home, trending,
 * stats, discovery, relay listings). Durable caching — both Next's fetch
 * cache and the LKG fallback — writes to R2 (a billed Class A op per entry),
 * which is only worth paying for keys that get re-read. Per-entity endpoints
 * (notes/profiles/hashtags/domains by id, search, suggest) have an
 * effectively unbounded key space — scraper botnets with spoofed browser UAs
 * walk millions of distinct ids per day, ignoring robots.txt — so a durable
 * cache entry for them is a write that will never be read back. Keep this
 * list in sync with the non-parameterized routes in
 * `lib/api/endpoints/shared.ts`.
 */
const BOUNDED_CACHE_PATHS = new Set<string>([
  "/api/v1/analytics/metrics",
  "/api/v1/discovery/home",
  "/api/v1/discovery/notes/trending",
  "/api/v1/discovery/notes/bookmarked",
  "/api/v1/discovery/notes/zapped",
  "/api/v1/discovery/long-form/trending",
  "/api/v1/discovery/media/trending",
  "/api/v1/discovery/profiles/trending",
  "/api/v1/discovery/conversations/hot",
  "/api/v1/discovery/profiles/rising",
  "/api/v1/discovery/profiles/followed",
  "/api/v1/discovery/profiles/supported",
  "/api/v1/discovery/hashtags/trending",
  "/api/v1/discovery/domains/trending",
  "/api/v1/discovery/stats/network",
  "/api/v1/discovery/stats/content",
  "/api/v1/discovery/stats/relays",
  "/api/v1/discovery/stats/series",
  "/api/v1/discovery/stats/clients",
  "/api/v1/discovery/stats/identity",
  "/api/v1/discovery/stats/zaps",
  "/api/v1/discovery/stats/accounts",
  "/api/v1/relays/health",
  "/api/v1/relays/popular",
  "/api/v1/relays/probe-health",
  "/api/v1/relays/propagation",
  "/api/v1/relays/overlap",
  "/api/v1/live",
]);

const commonLimits = new Set([
  "1",
  "2",
  "3",
  "4",
  "5",
  "6",
  "8",
  "10",
  "12",
  "20",
  "24",
  "25",
  "50",
  "100",
]);
export function admitsSharedQuery(path: string, query: URLSearchParams): boolean {
  if (!BOUNDED_CACHE_PATHS.has(path)) return false;
  const discovery = path.startsWith("/api/v1/discovery/") && !path.includes("/stats/");
  for (const [key, value] of query) {
    if (key === "window" && ["24h", "7d", "30d"].includes(value)) continue;
    if (key === "lang" && discovery && isSharedLanguage(value)) continue;
    if (key === "limit" && commonLimits.has(value)) continue;
    if (key === "offset" && value === "0" && discovery) continue;
    if (path.endsWith("/stats/series") && key === "metric" && isStatsSeriesMetric(value)) continue;
    if (
      path.endsWith("/media/trending") &&
      key === "format" &&
      ["pictures", "videos", "shorts"].includes(value)
    )
      continue;
    if (
      path.endsWith("/relays/popular") &&
      key === "scope" &&
      ["public", "public_inbox", "public_outbox", "dm_inbox"].includes(value)
    )
      continue;
    if (path.endsWith("/live") && key === "status" && ["live", "planned", "ended"].includes(value))
      continue;
    if (
      path.endsWith("/discovery/home") &&
      ["hashtags_limit", "domains_limit", "notes_limit"].includes(key) &&
      value === "20"
    )
      continue;
    return false;
  }
  return true;
}

export function buildLkgKey(path: string, query: URLSearchParams): string {
  const sorted = new URLSearchParams([...query.entries()].sort(([a], [b]) => a.localeCompare(b)));
  const qs = sorted.toString();
  return qs ? `lkg:${path}?${qs}` : `lkg:${path}`;
}

async function getBucket(): Promise<R2LikeBucket | null> {
  if (process.env.NOSTRMASH_STANDALONE === "1")
    return (await import("./standalone-lkg")).standaloneLkg;
  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare");
    const { env } = getCloudflareContext();
    const bucket = (env as { NEXT_INC_CACHE_R2_BUCKET?: R2LikeBucket }).NEXT_INC_CACHE_R2_BUCKET;
    return bucket ?? null;
  } catch {
    return null;
  }
}

async function readR2(key: string): Promise<LkgEntry | null> {
  try {
    const bucket = await getBucket();
    if (!bucket) return null;
    const object = await bucket.get(key);
    if (!object) return null;
    const parsed = (await object.json()) as LkgEntry;
    if (!parsed || typeof parsed.storedAt !== "number") return null;
    return parsed;
  } catch {
    return null;
  }
}

const R2_WRITE_THROTTLE_MS = 5 * 60 * 1000;

export async function storeLastKnownGood(key: string, payload: unknown): Promise<void> {
  const now = Date.now();
  const previous = memoryStore.get(key)?.persistedAt;
  const entry = { payload, storedAt: now };
  const slot = remember(key, entry, previous);
  if (!slot || pendingWrites.has(key) || pendingWrites.size >= 16) return;
  if (previous !== undefined && now - previous < R2_WRITE_THROTTLE_MS) return;
  pendingWrites.add(key);
  try {
    const bucket = await getBucket();
    if (!bucket) return;
    let persistedAt = previous;
    if (persistedAt === undefined) persistedAt = (await readR2(key))?.storedAt;
    if (persistedAt === undefined || now - persistedAt >= R2_WRITE_THROTTLE_MS) {
      await bucket.put(key, JSON.stringify(entry), {
        httpMetadata: { contentType: "application/json" },
      });
      persistedAt = now;
    }
    const current = memoryStore.get(key);
    if (current) current.persistedAt = persistedAt;
  } catch {
    // The local copy stays usable. The next refresh can retry persistence.
  } finally {
    pendingWrites.delete(key);
  }
}

export async function readLastKnownGood(key: string): Promise<LkgEntry | null> {
  const memory = readFreshMemory(key, MAX_AGE_MS);
  if (memory) return memory;
  const remote = await readR2(key);
  if (!remote || Date.now() - remote.storedAt >= MAX_AGE_MS || remote.storedAt > Date.now())
    return null;
  // A concurrent successful fetch may have installed a newer value during the read.
  const newer = readFreshMemory(key, MAX_AGE_MS);
  if (newer && newer.storedAt >= remote.storedAt) return newer;
  remember(key, remote, remote.storedAt);
  return remote;
}

export function markStaleDataServed(): void {
  getStaleRegistry().hit = true;
}

export function getStaleDataNotice(): string | null {
  return getStaleRegistry().hit ? STALE_NOTICE : null;
}

/** Test helper — clears the in-memory LKG store and stale-notice fallback. */
export function __resetLkgMemoryForTests(): void {
  memoryStore.clear();
  chars = 0;
  pendingWrites.clear();
  processFallbackRegistry = null;
}

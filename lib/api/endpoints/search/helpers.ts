import { getProfile } from "@/lib/api/endpoints/profiles";
import { isApiError } from "@/lib/api/errors";
import type { CacheClass } from "@/lib/caching/policies";
import type { Profile } from "@/lib/types/api";

export function dedupeProfiles(profiles: Profile[]): Profile[] {
  return Array.from(
    new Map(
      profiles
        .filter((profile) => typeof profile.pubkey === "string" && profile.pubkey.length > 0)
        .map((profile) => [profile.pubkey, profile])
    ).values()
  );
}

// Direct search lookups opt in to distinct temporary errors. Only the native
// not_found response can complete an otherwise empty search.
export function searchMiss(error: unknown): null {
  if (isApiError(error) && error.isNotFound && error.code === "not_found") return null;
  throw error;
}

export function lookupSearchProfile(pubkey: string, cacheClass: CacheClass) {
  return getProfile(pubkey, cacheClass, { explicitLookupStatus: true }).catch(searchMiss);
}

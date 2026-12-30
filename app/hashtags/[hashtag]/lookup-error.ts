import { isApiError } from "@/lib/api/errors";
import { toUserFacingErrorMessage } from "@/lib/errors/user-message";

export function isMissingHashtag(error: unknown): boolean {
  return isApiError(error) && error.isNotFound && error.code === "not_found";
}

export function hashtagLookupError(error: unknown, fallback: string): string {
  return isMissingHashtag(error)
    ? "This hashtag was not found in the index."
    : toUserFacingErrorMessage(error, fallback);
}

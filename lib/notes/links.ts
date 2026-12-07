import { isNoteMediaUrl } from "@/lib/notes/media";
import { extractUrls } from "@/lib/notes/text";

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

export function linkHostFromUrl(value: string): string | null {
  try {
    const host = new URL(value).hostname.toLowerCase().replace(/^www\./, "");
    return host.length > 0 ? host : null;
  } catch {
    return null;
  }
}

/** Non-media https links eligible for Open Graph preview cards. */
export function extractNoteLinkUrls(text: string, limit = 2): string[] {
  const urls: string[] = [];
  const count = Math.trunc(Math.max(0, limit));
  if (!count) return urls;
  for (const url of extractUrls(text)) {
    if (isHttpsUrl(url) && !isNoteMediaUrl(url)) {
      urls.push(url);
      if (urls.length >= count) break;
    }
  }
  return urls;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Remove link-preview candidate URLs (and compact `[host]` placeholders) from
 * note copy so cards own that presentation.
 */
export function stripNoteLinkPreviewUrls(
  text: string,
  rawContent: string = text,
  limit = 2
): string {
  const linkUrls = new Set(extractNoteLinkUrls(rawContent, limit));
  const linkHosts = new Set(
    Array.from(linkUrls)
      .map((url) => linkHostFromUrl(url))
      .filter((host): host is string => Boolean(host))
  );

  let result = text.replace(/https?:\/\/\S+/g, (match) => {
    const normalized = extractUrls(match)[0] ?? match.replace(/[),.;!?]+$/g, "");
    return linkUrls.has(normalized) ? "" : match;
  });

  for (const host of linkHosts) {
    result = result.replace(new RegExp(`\\[${escapeRegExp(host)}\\]`, "gi"), "");
  }

  return result
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

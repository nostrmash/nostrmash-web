import type { EventRecord } from "@/lib/types/api";

import {
  formatMentionLabel,
  formatNaddrLabel,
  formatUrlForDisplay,
  lookupProfileByHandle,
  stripEmojiShortcodes,
  truncateIdentifier,
} from "@/components/explorer/utils";
import type { NoteContentResolution } from "@/components/explorer/note-content";
import { stripNoteLinkPreviewUrls } from "@/lib/notes/links";
import { isNoteMediaUrl, stripNoteMediaUrls } from "@/lib/notes/media";
import { extractUrls } from "@/lib/notes/text";
import { tokenizeNoteContent, type TokenizeOptions } from "@/lib/notes/tokenize";

export type NotePreviewMode =
  | "standard_text_preview"
  | "media_led_preview"
  | "link_led_preview"
  | "config_raw_data_preview"
  | "long_identifier_heavy_preview";

export interface NotePreviewPresentation {
  mode: NotePreviewMode;
  isCompact: boolean;
  containsRaw: boolean;
  firstLine?: string;
  domains: string[];
  contentForCard: string;
  rawContent: string;
  prefersMediaFirst: boolean;
}

const URL_PATTERN = /https?:\/\/[^\s<>"'`]+/gi;
const BECH32_TOKEN_PATTERN =
  /\b(?:note|nevent|nprofile|npub|nsec|naddr|nrelay)1[023456789acdefghjklmnpqrstuvwxyz]{20,}\b/i;
const HEX_TOKEN_PATTERN = /\b[a-f0-9]{48,}\b/i;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function extractNotePreviewPayload(note: EventRecord): Record<string, unknown> | null {
  const raw = asRecord((note as Record<string, unknown>).preview);
  return raw;
}

function extractDomains(urls: string[]): string[] {
  const domains = urls
    .map((rawUrl) => {
      try {
        const url = new URL(rawUrl);
        return url.hostname.toLowerCase().replace(/^www\./, "");
      } catch {
        return null;
      }
    })
    .filter((domain): domain is string => typeof domain === "string" && domain.length > 0);
  return Array.from(new Set(domains));
}

function stripEmbeddedUrls(value: string, rawContent: string, linkLimit = 2): string {
  return stripNoteLinkPreviewUrls(stripNoteMediaUrls(value, rawContent), rawContent, linkLimit);
}

function normalizeLinksForDisplay(value: string, rawContent: string = value): string {
  return stripEmbeddedUrls(value, rawContent).replace(URL_PATTERN, (match) =>
    formatUrlForDisplay(match, "secondary")
  );
}

function clampText(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, maxLength - 1).trimEnd()}…`;
}

function firstNonEmptyLine(value: string): string | undefined {
  const line = value
    .split("\n")
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0);
  return line ? clampText(normalizeLinksForDisplay(line), 140) : undefined;
}

function hasMediaUrls(urls: string[]): boolean {
  return urls.some((url) => isNoteMediaUrl(url));
}

function isUrlHeavy(content: string, urls: string[]): boolean {
  if (urls.length === 0 || content.length === 0) return false;
  const urlChars = urls.reduce((total, url) => total + url.length, 0);
  const ratio = urlChars / content.length;
  return urls.length >= 3 || ratio >= 0.45;
}

function isConfigLike(content: string, urls: string[]): boolean {
  const lines = content
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length < 3) return false;
  const kvLines = lines.filter((line) => line.includes(":") || line.includes("=")).length;
  const braceLines = lines.filter((line) => /[{}\[\]]/.test(line)).length;
  const relayLines = lines.filter((line) => /wss:\/\//i.test(line)).length;
  if (relayLines >= 3) return true;
  if (kvLines >= 3 && (braceLines >= 2 || relayLines >= 2)) return true;
  if ((content.startsWith("{") || content.startsWith("[")) && urls.length >= 2 && braceLines >= 2) {
    return true;
  }
  return false;
}

const SYNTHETIC_PREVIEW_SUMMARY_PATTERN =
  /^(?:raw )?(?:config-like|identifier-heavy) note(?:\s*[-—]\s*|\s+)from\b/i;

function isSyntheticPreviewSummary(value: string): boolean {
  return SYNTHETIC_PREVIEW_SUMMARY_PATTERN.test(value.trim());
}

function isIdentifierHeavy(content: string): boolean {
  const tokens = content.split(/\s+/).filter((token) => token.length > 0);
  if (tokens.length === 0) return false;
  const veryLongToken = tokens.some((token) => token.length >= 128);
  if (veryLongToken) return true;
  const longIdentifierRuns = tokens.filter((token) => {
    const cleaned = token.replace(/[^a-z0-9_-]/gi, "");
    if (cleaned.length < 64) return false;
    const identifierRuneCount = cleaned.split("").filter((char) => /[a-z0-9_-]/i.test(char)).length;
    return identifierRuneCount / cleaned.length >= 0.9;
  }).length;
  if (longIdentifierRuns >= 2) return true;
  const bech32Matches = content.match(new RegExp(BECH32_TOKEN_PATTERN, "gi")) ?? [];
  const hexMatches = content.match(new RegExp(HEX_TOKEN_PATTERN, "gi")) ?? [];
  return bech32Matches.length >= 2 || hexMatches.length >= 3;
}

function classifyFallback(content: string): NotePreviewPresentation {
  const urls = extractUrls(content);
  const domains = extractDomains(urls);
  const firstLine = firstNonEmptyLine(content);
  const mediaLed = hasMediaUrls(urls);
  const configLike = isConfigLike(content, urls);
  const identifierHeavy = isIdentifierHeavy(content);
  const urlHeavy = isUrlHeavy(content, urls);
  const normalized = normalizeLinksForDisplay(content.replace(/\n{3,}/g, "\n\n"), content).trim();

  if (configLike) {
    return {
      mode: "config_raw_data_preview",
      isCompact: true,
      containsRaw: true,
      firstLine,
      domains,
      contentForCard: clampText(normalized, 140),
      rawContent: content,
      prefersMediaFirst: false,
    };
  }

  if (identifierHeavy) {
    return {
      mode: "long_identifier_heavy_preview",
      isCompact: true,
      containsRaw: true,
      firstLine,
      domains,
      contentForCard: clampText(normalized, 140),
      rawContent: content,
      prefersMediaFirst: false,
    };
  }

  if (mediaLed) {
    return {
      mode: "media_led_preview",
      isCompact: false,
      containsRaw: false,
      firstLine,
      domains,
      contentForCard: clampText(normalized, 280),
      rawContent: content,
      prefersMediaFirst: true,
    };
  }

  if (urlHeavy) {
    return {
      mode: "link_led_preview",
      isCompact: false,
      containsRaw: false,
      firstLine,
      domains,
      contentForCard: clampText(normalized, 220),
      rawContent: content,
      prefersMediaFirst: false,
    };
  }

  return {
    mode: "standard_text_preview",
    isCompact: false,
    containsRaw: false,
    firstLine,
    domains,
    contentForCard: stripEmbeddedUrls(content, content),
    rawContent: content,
    prefersMediaFirst: false,
  };
}

/** Cards only need the layout choice; avoid building the editorial preview text. */
export function notePrefersMediaFirst(note: EventRecord): boolean {
  const content = typeof note.content === "string" ? note.content.trim() : "";
  if (!content) return false;
  if (asString(extractNotePreviewPayload(note)?.mode) === "media_led_preview") return true;
  const urls = extractUrls(content);
  return hasMediaUrls(urls) && !isConfigLike(content, urls) && !isIdentifierHeavy(content);
}

export function getNotePreviewPresentation(note: EventRecord): NotePreviewPresentation {
  const content = typeof note.content === "string" ? note.content.trim() : "";
  if (content.length === 0) {
    return {
      mode: "standard_text_preview",
      isCompact: false,
      containsRaw: false,
      firstLine: undefined,
      domains: [],
      contentForCard: "(no content)",
      rawContent: "",
      prefersMediaFirst: false,
    };
  }

  const fallback = classifyFallback(content);
  const previewPayload = extractNotePreviewPayload(note);
  if (!previewPayload) return fallback;

  const mode = asString(previewPayload.mode) as NotePreviewMode | undefined;
  const displayContent = asString(previewPayload.display_content);
  const firstLine = asString(previewPayload.first_line) ?? fallback.firstLine;
  const domains = asStringArray(previewPayload.domains);
  const isCompact = asBoolean(previewPayload.is_compact) ?? fallback.isCompact;
  const containsRaw = asBoolean(previewPayload.contains_raw) ?? fallback.containsRaw;
  const resolvedMode = mode ?? fallback.mode;
  const useDisplayContent =
    displayContent !== undefined && !isSyntheticPreviewSummary(displayContent);
  const normalizedDisplay = useDisplayContent
    ? clampText(
        normalizeLinksForDisplay(displayContent, content),
        resolvedMode === "standard_text_preview" ? 500 : 280
      )
    : fallback.contentForCard;

  return {
    mode: resolvedMode,
    isCompact,
    containsRaw,
    firstLine,
    domains: domains.length > 0 ? domains : fallback.domains,
    contentForCard: normalizedDisplay,
    rawContent: content,
    prefersMediaFirst: resolvedMode === "media_led_preview" || fallback.prefersMediaFirst,
  };
}

function resolveEditorialTokens(
  text: string,
  resolution?: NoteContentResolution,
  options?: TokenizeOptions
): string {
  return tokenizeNoteContent(text, options)
    .map((token) => {
      switch (token.type) {
        case "text":
          return token.value;
        case "url":
          return formatUrlForDisplay(token.href, "secondary");
        case "hashtag":
          return `#${token.tag}`;
        case "mention":
          return formatMentionLabel(token.pubkey, resolution?.profilesByPubkey);
        case "handle": {
          const profile = lookupProfileByHandle(token.handle, resolution?.profilesByPubkey);
          return profile?.pubkey
            ? formatMentionLabel(profile.pubkey, resolution?.profilesByPubkey)
            : token.value;
        }
        case "event": {
          const quoted =
            resolution?.eventsById?.[token.id] ?? resolution?.eventsById?.[token.id.toLowerCase()];
          // The overview renders the note itself; the id would only repeat it.
          if (quoted) return "";
          return truncateIdentifier(token.value.replace(/^nostr:/i, ""), "note", "primary");
        }
        case "address":
          return formatNaddrLabel(token, resolution?.profilesByPubkey);
        case "redacted":
          return "[redacted nsec]";
        default:
          return "";
      }
    })
    .join("");
}

/**
 * Profile metadata and other JSON blobs are not a sentence. Keep a name or
 * about line when one is present; otherwise show nothing.
 */
function readableActivitySource(content: string): string {
  const trimmed = content.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return content;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "";
    const record = parsed as Record<string, unknown>;
    const about = typeof record.about === "string" ? record.about.trim() : "";
    const displayName = typeof record.display_name === "string" ? record.display_name.trim() : "";
    const name = typeof record.name === "string" ? record.name.trim() : "";
    return about || displayName || name;
  } catch {
    return "";
  }
}

/** One reading line for profile activity: names, short note ids, short URLs. */
export function activitySnippet(
  note: Pick<EventRecord, "content" | "tags">,
  resolution?: NoteContentResolution
): string {
  const content = readableActivitySource(typeof note.content === "string" ? note.content : "");
  const withoutMedia = stripNoteMediaUrls(content);
  return stripEmojiShortcodes(
    resolveEditorialTokens(withoutMedia, resolution, { tags: note.tags }).replace(/\s+/g, " ")
  );
}

export function getEditorialNoteText(
  note: EventRecord,
  resolution?: NoteContentResolution
): string {
  const content = typeof note.content === "string" ? note.content : "";
  const preview = getNotePreviewPresentation(note);
  const stripped = stripEmbeddedUrls(content || preview.contentForCard, preview.rawContent, 1);
  const resolved = resolveEditorialTokens(stripped, resolution, { tags: note.tags })
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!preview.containsRaw) return resolved;

  return resolved
    .replace(new RegExp(`(?:nostr:)?${BECH32_TOKEN_PATTERN.source}`, "gi"), (match) =>
      truncateIdentifier(match.replace(/^nostr:/i, ""), "note", "primary")
    )
    .replace(new RegExp(HEX_TOKEN_PATTERN.source, "gi"), (match) =>
      truncateIdentifier(match, "event", "primary")
    )
    .replace(/\s{2,}/g, " ")
    .trim();
}

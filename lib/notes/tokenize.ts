import { cache } from "react";
import { decodeNip19, type Nip19Decoded } from "@/lib/nostr/nip19";
import {
  BARE_HOST_PATTERN,
  HASHTAG_PATTERN,
  RELAY_URL_PATTERN,
  toAbsoluteHttpUrl,
  trimUrlTrailingPunctuation,
  URL_PATTERN,
} from "@/lib/notes/text";

export type NoteToken =
  | { type: "text"; value: string }
  | { type: "url"; value: string; href: string; label?: string }
  | { type: "hashtag"; value: string; tag: string }
  | { type: "mention"; value: string; pubkey: string; relays?: string[] }
  | { type: "handle"; value: string; handle: string }
  | { type: "event"; value: string; id: string; author?: string; kind?: number; relays?: string[] }
  | {
      type: "address";
      value: string;
      identifier: string;
      pubkey: string;
      kind: number;
      relays?: string[];
    }
  | { type: "redacted"; value: string; reason: "nsec" };

export type TokenizeOptions = {
  tags?: unknown;
};

const HEX_64 = /^[0-9a-f]{64}$/i;
const BECH32_ENTITY_PREFIX = /^(?:npub|nsec|note|nprofile|nevent|naddr|nrelay)1/i;
const BECH32_PATTERN =
  /(?:nostr:)?(npub|nsec|note|nprofile|nevent|naddr)1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{6,}/gi;
const NIP08_PATTERN = /#\[(\d+)\]/g;
const HANDLE_PATTERN =
  /(?<![A-Za-z0-9_/])@([A-Za-z0-9_.-]{1,64}(?:@[A-Za-z0-9.-]+\.[A-Za-z]{2,24})?)/g;

type Match = { start: number; end: number; token: NoteToken };

export function normalizeEventTags(tags: unknown): string[][] {
  if (!Array.isArray(tags)) return [];
  const normalized: string[][] = [];
  for (const tag of tags) {
    if (!Array.isArray(tag)) continue;
    const parts = tag.filter((part): part is string => typeof part === "string");
    if (parts.length >= 2) normalized.push(parts);
  }
  return normalized;
}

export function parseAddressPointer(
  value: string
): { kind: number; pubkey: string; identifier: string } | null {
  const firstColon = value.indexOf(":");
  const secondColon = firstColon >= 0 ? value.indexOf(":", firstColon + 1) : -1;
  if (firstColon <= 0 || secondColon <= firstColon) return null;
  const kind = Number(value.slice(0, firstColon));
  const pubkey = value.slice(firstColon + 1, secondColon);
  const identifier = value.slice(secondColon + 1);
  if (!Number.isInteger(kind) || kind < 0 || !HEX_64.test(pubkey)) return null;
  return { kind, pubkey: pubkey.toLowerCase(), identifier };
}

function entityToToken(raw: string, decoded: Nip19Decoded): NoteToken | null {
  switch (decoded.type) {
    case "nsec":
      return { type: "redacted", value: raw, reason: "nsec" };
    case "npub":
      return { type: "mention", value: raw, pubkey: decoded.data };
    case "nprofile":
      return {
        type: "mention",
        value: raw,
        pubkey: decoded.data.pubkey,
        relays: decoded.data.relays,
      };
    case "note":
      return { type: "event", value: raw, id: decoded.data };
    case "nevent":
      return {
        type: "event",
        value: raw,
        id: decoded.data.id,
        author: decoded.data.author,
        kind: decoded.data.kind,
        relays: decoded.data.relays,
      };
    case "naddr":
      return {
        type: "address",
        value: raw,
        identifier: decoded.data.identifier,
        pubkey: decoded.data.pubkey,
        kind: decoded.data.kind,
        relays: decoded.data.relays,
      };
    default:
      return null;
  }
}

function isMentionEntity(decoded: Nip19Decoded): boolean {
  return decoded.type === "npub" || decoded.type === "nprofile";
}

function tagToToken(tag: string[] | undefined, raw: string): NoteToken | null {
  if (!tag || tag.length < 2) return null;
  const kind = tag[0];
  const value = tag[1];
  if (!kind || !value) return null;
  if (kind === "p" && HEX_64.test(value)) {
    return { type: "mention", value: raw, pubkey: value.toLowerCase() };
  }
  if (kind === "e" && HEX_64.test(value)) {
    return { type: "event", value: raw, id: value.toLowerCase() };
  }
  if (kind === "a") {
    const pointer = parseAddressPointer(value);
    if (!pointer) return null;
    return { type: "address", value: raw, ...pointer };
  }
  return null;
}

const MARKDOWN_LINK_PATTERN = /\[([^\]\n]{1,180})\]\(\s*([^)\n]*)\s*\)/g;

function markdownLinkHref(raw: string): string | null {
  const trimmed = raw.trim().replace(/^<|>$/g, "").replace(/^\\?"/, "").replace(/\\?"$/, "").trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

function collectMatches(content: string, tags: string[][]): Match[] {
  const matches: Match[] = [];
  // Each pattern scans left to right. Marking source positions keeps the
  // precedence between patterns without comparing each match to every earlier one.
  let occupied: Uint8Array | undefined;

  function add(match: Match) {
    occupied ??= new Uint8Array(content.length);
    occupied.fill(1, match.start, match.end);
    matches.push(match);
  }

  function overlaps(start: number, end: number): boolean {
    if (!occupied) return false;
    for (let index = start; index < end; index++) {
      if (occupied[index]) return true;
    }
    return false;
  }

  for (const match of content.matchAll(new RegExp(MARKDOWN_LINK_PATTERN.source, "g"))) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    const label = (match[1] ?? "").trim();
    const href = markdownLinkHref(match[2] ?? "");
    if (href && label) {
      add({
        start,
        end,
        token: { type: "url", value: href, href, label },
      });
      continue;
    }
    if (label) {
      add({ start, end, token: { type: "text", value: label } });
    }
  }

  for (const match of content.matchAll(new RegExp(URL_PATTERN.source, URL_PATTERN.flags))) {
    const start = match.index ?? 0;
    const { href } = trimUrlTrailingPunctuation(match[0]);
    if (!href) continue;
    add({
      start,
      end: start + href.length,
      token: { type: "url", value: href, href },
    });
  }

  for (const match of content.matchAll(
    new RegExp(RELAY_URL_PATTERN.source, RELAY_URL_PATTERN.flags)
  )) {
    const start = match.index ?? 0;
    const { href } = trimUrlTrailingPunctuation(match[0]);
    if (!href) continue;
    const end = start + href.length;
    if (overlaps(start, end)) continue;
    add({
      start,
      end,
      token: { type: "url", value: href, href },
    });
  }

  for (const match of content.matchAll(
    new RegExp(BARE_HOST_PATTERN.source, BARE_HOST_PATTERN.flags)
  )) {
    const start = match.index ?? 0;
    const { href: rawHost } = trimUrlTrailingPunctuation(match[0]);
    if (!rawHost) continue;
    const end = start + rawHost.length;
    if (overlaps(start, end)) continue;
    const href = toAbsoluteHttpUrl(rawHost);
    if (!href) continue;
    add({
      start,
      end,
      token: { type: "url", value: rawHost, href },
    });
  }

  for (const match of content.matchAll(new RegExp(BECH32_PATTERN.source, BECH32_PATTERN.flags))) {
    const raw = match[0];
    let start = match.index ?? 0;
    const end = start + raw.length;
    if (overlaps(start, end)) continue;
    const decoded = decodeNip19(raw);
    if (!decoded) continue;
    const token = entityToToken(raw, decoded);
    if (!token) continue;
    // Consume a leading @ so `@npub1…` does not render as `@@Alice`.
    if (start > 0 && content[start - 1] === "@" && isMentionEntity(decoded)) {
      if (overlaps(start - 1, start)) continue;
      start -= 1;
    }
    add({ start, end, token });
  }

  for (const match of content.matchAll(new RegExp(NIP08_PATTERN.source, NIP08_PATTERN.flags))) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (overlaps(start, end)) continue;
    const index = Number(match[1]);
    if (!Number.isInteger(index) || index < 0) continue;
    const token = tagToToken(tags[index], match[0]);
    if (!token) continue;
    add({ start, end, token });
  }

  for (const match of content.matchAll(new RegExp(HASHTAG_PATTERN.source, HASHTAG_PATTERN.flags))) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (overlaps(start, end)) continue;
    const tag = (match[1] ?? "").toLowerCase();
    if (!tag) continue;
    add({
      start,
      end,
      token: { type: "hashtag", value: match[0], tag },
    });
  }

  for (const match of content.matchAll(new RegExp(HANDLE_PATTERN.source, HANDLE_PATTERN.flags))) {
    let handle = match[1] ?? "";
    handle = handle.replace(/[.-]+$/g, "");
    if (!handle || BECH32_ENTITY_PREFIX.test(handle)) continue;
    const start = match.index ?? 0;
    const end = start + 1 + handle.length;
    if (overlaps(start, end)) continue;
    add({
      start,
      end,
      token: { type: "handle", value: `@${handle}`, handle },
    });
  }

  return matches.sort((a, b) => a.start - b.start || b.end - a.end);
}

/** Cap hostile notes before the matcher walks them. Typical events are far smaller. */
export const MAX_NOTE_CHARS = 100_000;

/** Tokenize note content into linkified / redacted segments. */
export function tokenizeNoteContent(content: string, options?: TokenizeOptions): NoteToken[] {
  // Long notes can expand into thousands of tokens. Keeping their parsed
  // trees until the end of a render raises peak heap on concurrent feeds.
  return content.length <= 2048
    ? cachedTokens(content, options?.tags)
    : tokenizeWithTags(content, options?.tags);
}

// The resolver and server-rendered cards share tokens within a single render.
const cachedTokens = cache(tokenizeWithTags);
function tokenizeWithTags(content: string, tags: unknown): NoteToken[] {
  if (!content) return [{ type: "text", value: "" }];
  const truncated = content.length > MAX_NOTE_CHARS;
  const source = truncated ? content.slice(0, MAX_NOTE_CHARS) : content;

  const matches = collectMatches(source, normalizeEventTags(tags));
  const tokens: NoteToken[] = [];
  let cursor = 0;

  for (const match of matches) {
    if (match.start < cursor) continue;
    if (match.start > cursor) {
      tokens.push({ type: "text", value: source.slice(cursor, match.start) });
    }
    tokens.push(match.token);
    cursor = match.end;
  }

  if (cursor < source.length) {
    tokens.push({ type: "text", value: source.slice(cursor) });
  }

  if (truncated) tokens.push({ type: "text", value: "…" });
  return tokens.length > 0 ? tokens : [{ type: "text", value: source }];
}

/** Collect referenced pubkeys / event ids for batch hydration. */
export function collectTokenReferences(tokens: NoteToken[]): {
  pubkeys: string[];
  eventIds: string[];
} {
  const pubkeys = new Set<string>();
  const eventIds = new Set<string>();
  for (const token of tokens) {
    if (token.type === "mention") pubkeys.add(token.pubkey);
    if (token.type === "event") {
      eventIds.add(token.id);
      if (token.author) pubkeys.add(token.author);
    }
    if (token.type === "address") pubkeys.add(token.pubkey);
  }
  return { pubkeys: [...pubkeys], eventIds: [...eventIds] };
}

/** Extra p/e pointers used to resolve bare `@handle` mentions. */
export function collectHandleSupportReferences(tags: unknown): {
  pubkeys: string[];
  eventIds: string[];
} {
  const pubkeys = new Set<string>();
  const eventIds = new Set<string>();
  for (const tag of normalizeEventTags(tags)) {
    if (tag[0] === "p" && HEX_64.test(tag[1] ?? "")) pubkeys.add(tag[1]!.toLowerCase());
    if (tag[0] === "e" && HEX_64.test(tag[1] ?? "")) eventIds.add(tag[1]!.toLowerCase());
    if (tag[0] === "a") {
      const pointer = parseAddressPointer(tag[1] ?? "");
      if (pointer) pubkeys.add(pointer.pubkey);
    }
  }
  return { pubkeys: [...pubkeys], eventIds: [...eventIds] };
}

import Link from "@/components/app-link";
import { noteHref } from "@/lib/routing/params";
import {
  PreviewLineLayout,
  type PreviewLayoutPart,
} from "@/components/explorer/preview-line-layout";

import { NoteMedia } from "@/components/explorer/note-media";
import { PostEngagement } from "@/components/explorer/post-engagement";
import { TopZap } from "@/components/explorer/top-zap";
import {
  formatMentionLabel,
  formatNaddrLabel,
  formatUrlForDisplay,
  lookupProfileByHandle,
  lookupProfileByPubkey,
  postEngagementStats,
  sanitizeExternalHref,
  stripEmojiShortcodes,
  truncateIdentifier,
} from "@/components/explorer/utils";
import { extractNoteMediaAttachments, isNoteMediaUrl, stripNoteMediaUrls } from "@/lib/notes/media";
import { readReactionBreakdown } from "@/lib/notes/reaction-breakdown";
import { extractImetaAttachments } from "@/lib/notes/media-event";
import { hexToNpub } from "@/lib/nostr/nip19";
import { splitNoteBlocks, stripInlineMarkdown } from "@/lib/notes/lightweight-markdown";
import { tokenizeNoteContent, type NoteToken } from "@/lib/notes/tokenize";
import { HighlightedText } from "@/components/search/highlighted-text";
import { isHiddenNoteKind } from "@/lib/api/normalize";
import { buildProfileActivityTabHref } from "@/lib/profile/activity-tabs";
import type { EventRecord, Profile } from "@/lib/types/api";

export type NoteContentResolution = {
  profilesByPubkey?: Record<string, Profile | undefined>;
  eventsById?: Record<string, EventRecord | undefined>;
};

function naddrActivityTab(kind: number): "long_form" | "media" | "live" | "notes" {
  if (kind === 30023) return "long_form";
  if (kind === 30311) return "live";
  if (kind === 20 || kind === 21 || kind === 22 || kind === 34235 || kind === 34236) return "media";
  return "notes";
}

function naddrHref(pubkey: string, kind: number): string {
  const npub = hexToNpub(pubkey) ?? pubkey;
  return buildProfileActivityTabHref(
    `/profiles/${encodeURIComponent(npub)}`,
    new URLSearchParams(),
    naddrActivityTab(kind)
  );
}

function QuoteCard({
  event,
  author,
  resolution,
}: {
  event: EventRecord;
  author?: Profile;
  resolution?: NoteContentResolution;
}) {
  const id =
    (typeof event.id === "string" && event.id) ||
    (typeof event.event_id === "string" && event.event_id) ||
    "";
  const href = id ? `/notes/${encodeURIComponent(id)}` : undefined;
  const label =
    (typeof author?.display_name === "string" && author.display_name) ||
    (typeof author?.name === "string" && author.name) ||
    (typeof event.pubkey === "string" ? event.pubkey.slice(0, 12) : "Note");
  const raw = typeof event.content === "string" ? event.content : "";
  const tagged = extractImetaAttachments(event.tags);
  const cleaned =
    raw.length > 0
      ? stripNoteMediaUrls(
          raw,
          raw,
          tagged.map((item) => item.url)
        )
      : "";
  const hasMedia = extractNoteMediaAttachments(raw).length > 0 || tagged.length > 0;

  const header = <div className="text-ink-soft text-xs font-medium">{label}</div>;

  return (
    <div className="border-edge/80 bg-surface-sunken/40 mt-1.5 rounded-lg border px-3 py-2">
      {href ? (
        <Link href={href} className="hover:text-ink-strong block transition">
          {header}
        </Link>
      ) : (
        header
      )}
      {cleaned.length > 0 ? (
        <NoteContent
          tokens={tokenizeNoteContent(cleaned, { tags: event.tags })}
          className="text-ink-dim mt-1 line-clamp-3 text-sm break-words whitespace-pre-wrap"
          showQuotes={false}
          resolution={resolution}
        />
      ) : hasMedia ? null : (
        <p className="text-ink-dim mt-1 line-clamp-3 text-sm break-words whitespace-pre-wrap">
          (no content)
        </p>
      )}
      {hasMedia ? <NoteMedia content={raw} tags={event.tags} variant="thread" /> : null}
      <PostEngagement
        stats={postEngagementStats(event)}
        reactionBreakdown={readReactionBreakdown(event)}
        className="mt-2"
      />
      <TopZap source={event} />
    </div>
  );
}

/** Notes this text points at, once each, when the event was loaded. */
export function MentionedNoteCards({
  content,
  tags,
  resolution,
  className = "",
}: {
  content: string;
  tags?: unknown;
  resolution?: NoteContentResolution;
  className?: string;
}) {
  if (!resolution?.eventsById) return null;
  const seen = new Set<string>();
  const cards = [];
  for (const token of tokenizeNoteContent(content, { tags })) {
    if (token.type !== "event") continue;
    const id = token.id.toLowerCase();
    if (seen.has(id)) continue;
    const event = resolution?.eventsById?.[token.id] ?? resolution?.eventsById?.[id];
    if (!event || isHiddenNoteKind(event)) continue;
    seen.add(id);
    const author =
      typeof event.pubkey === "string"
        ? lookupProfileByPubkey(event.pubkey, resolution?.profilesByPubkey)
        : undefined;
    cards.push(<QuoteCard key={id} event={event} author={author} resolution={resolution} />);
  }
  if (cards.length === 0) return null;
  return <div className={className}>{cards}</div>;
}

export type NoteContentSize = "list" | "reply" | "detail" | "profile" | "lead";

const SIZE_CLASS: Record<NoteContentSize, string> = {
  list: "text-ink text-sm leading-5 sm:leading-6",
  reply: "text-ink nm-reply-body",
  detail: "text-ink nm-note-body",
  profile: "text-ink max-w-[65ch] text-base leading-7",
  // Inherit the display size and ink from the lead wrapper.
  lead: "",
};

function omitUnresolvedShortcodes(value: string): string {
  return value.replace(/:[a-z0-9_+-]{2,}:/gi, "");
}

function quoteExcerpt(content: string | undefined): string {
  if (typeof content !== "string") return "";
  const trimmed = content.trim();
  if (!trimmed || trimmed.startsWith("{") || trimmed.startsWith("[")) return "";
  const stripped = stripEmojiShortcodes(stripNoteMediaUrls(trimmed));
  if (!stripped) return "";
  const units = [...stripped];
  if (units.length <= 72) return stripped;
  return `${units.slice(0, 71).join("").trimEnd()}…`;
}

function eventLinkLabel(value: string, id: string, quoted?: EventRecord): string {
  const excerpt = quoted ? quoteExcerpt(quoted.content) : "";
  if (excerpt) return excerpt;
  const raw = value.replace(/^nostr:/i, "").trim();
  return truncateIdentifier(raw || id, "note", "primary");
}

function relayLink(href: string): { host: string } | null {
  if (!/^wss?:\/\//i.test(href)) return null;
  try {
    const host = new URL(href).hostname.replace(/\.$/, "");
    return host ? { host } : null;
  } catch {
    const host = href.replace(/^wss?:\/\//i, "").split("/")[0] ?? "";
    return host ? { host } : null;
  }
}

// Even on the widest feed, two lines occupy far fewer than 512 visible characters.
// Keep link targets intact and count only rendered content (media URLs can be invisible).
const PREVIEW_CHARACTERS = 512;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function takePreviewText(raw: string, remaining: number): [string, number] {
  const value = stripInlineMarkdown(omitUnresolvedShortcodes(raw));
  if (!value.trim()) return [value, remaining];
  if (value.length <= remaining && /^[\x20-\x7e]*$/u.test(value)) {
    return [value, remaining - value.replace(/ /g, "").length];
  }
  for (const { segment, index } of graphemes.segment(value)) {
    if (!segment.trim()) continue;
    if (remaining === 0) return [value.slice(0, index) + "…", 0];
    remaining--;
  }
  return [value, remaining];
}

export function NoteContent({
  tokens,
  className = "",
  showQuotes = true,
  resolution,
  hideLinkPreviewUrls = [],
  as: Tag = "div",
  size = "list",
  highlightTerms,
  chips = false,
  clampedPreview = false,
}: {
  tokens: NoteToken[];
  className?: string;
  showQuotes?: boolean;
  resolution?: NoteContentResolution;
  /** URLs rendered as preview cards; omit from inline link text. */
  hideLinkPreviewUrls?: string[];
  as?: "div" | "span";
  /** Type scale: list cards stay compact; the detail page reads at prose size. */
  size?: NoteContentSize;
  highlightTerms?: string[];
  /** Render hashtags as chips. Used for profile bios. */
  chips?: boolean;
  clampedPreview?: boolean;
}) {
  const hiddenLinks = new Set(hideLinkPreviewUrls);
  const highlight = Boolean(highlightTerms?.length);
  const handles = new Map<string, Profile | undefined>();
  let remaining = PREVIEW_CHARACTERS;
  function renderToken(token: NoteToken, index: number, previewText?: string) {
    const key = `${token.type}-${index}`;
    switch (token.type) {
      case "text": {
        const value = previewText ?? stripInlineMarkdown(omitUnresolvedShortcodes(token.value));
        if (value.length === 0) return null;
        // Text in ordinary feeds needs no element for highlight styling.
        return highlight ? (
          <HighlightedText key={key} value={value} terms={highlightTerms} />
        ) : (
          value
        );
      }
      case "url": {
        const relay = relayLink(token.href);
        if (relay) {
          return (
            <Link
              key={key}
              href={`/relays/${encodeURIComponent(relay.host)}`}
              title={token.href}
              className="text-link hover:text-link-hover whitespace-nowrap underline-offset-2 hover:underline"
            >
              {relay.host}
            </Link>
          );
        }
        // Media and card-preview URLs are rendered elsewhere.
        if (isNoteMediaUrl(token.href) || hiddenLinks.has(token.href)) return null;
        const href = sanitizeExternalHref(token.href);
        if (!href) return <span key={key}>{token.value}</span>;
        const label = token.label?.trim() || formatUrlForDisplay(token.href, "secondary");
        return (
          <a
            key={key}
            href={href}
            title={href}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="text-link hover:text-link-hover underline-offset-2 hover:underline"
          >
            {label}
          </a>
        );
      }
      case "hashtag":
        return (
          <Link
            key={key}
            href={`/hashtags/${encodeURIComponent(token.tag)}`}
            className={
              chips
                ? "border-edge-strong text-ink-soft hover:text-ink rounded-full border px-1.5 py-0.5 text-xs font-medium whitespace-nowrap"
                : "text-link hover:text-link-hover font-medium whitespace-nowrap"
            }
          >
            {highlight ? (
              <HighlightedText value={`#${token.tag}`} terms={highlightTerms} />
            ) : (
              `#${token.tag}`
            )}
          </Link>
        );
      case "mention": {
        const npub = hexToNpub(token.pubkey) ?? token.pubkey;
        return (
          <Link
            key={key}
            href={`/profiles/${encodeURIComponent(npub)}`}
            className="text-link hover:text-link-hover font-medium"
            title={npub}
          >
            {formatMentionLabel(token.pubkey, resolution?.profilesByPubkey)}
          </Link>
        );
      }
      case "handle": {
        if (!handles.has(token.handle)) {
          handles.set(
            token.handle,
            lookupProfileByHandle(token.handle, resolution?.profilesByPubkey)
          );
        }
        const profile = handles.get(token.handle);
        const pubkey = typeof profile?.pubkey === "string" ? profile.pubkey : "";
        if (!pubkey) return token.value;
        const npub = hexToNpub(pubkey) ?? pubkey;
        return (
          <Link
            key={key}
            href={`/profiles/${encodeURIComponent(npub)}`}
            className="text-link hover:text-link-hover font-medium"
            title={npub}
          >
            {formatMentionLabel(pubkey, resolution?.profilesByPubkey)}
          </Link>
        );
      }
      case "event": {
        const quoted =
          resolution?.eventsById?.[token.id] ?? resolution?.eventsById?.[token.id.toLowerCase()];
        const author = quoted?.pubkey
          ? lookupProfileByPubkey(quoted.pubkey, resolution?.profilesByPubkey)
          : undefined;
        return (
          <span key={key} className="inline">
            <Link
              href={noteHref(token.id, token.value)}
              className="text-link hover:text-link-hover font-medium"
              title={token.id}
            >
              {eventLinkLabel(token.value, token.id, showQuotes ? undefined : quoted)}
            </Link>
            {showQuotes && quoted ? (
              <QuoteCard event={quoted} author={author} resolution={resolution} />
            ) : null}
          </span>
        );
      }
      case "address": {
        const addressLabel = formatNaddrLabel(token, resolution?.profilesByPubkey);
        return (
          <Link
            key={key}
            href={naddrHref(token.pubkey, token.kind)}
            className="text-link hover:text-link-hover font-medium"
            title={`kind:${token.kind} ${token.identifier}`}
          >
            {addressLabel}
          </Link>
        );
      }
      case "redacted":
        return (
          <span
            key={key}
            className="bg-danger/15 text-danger rounded px-1 font-mono text-xs"
            title="Secret key redacted"
          >
            [redacted nsec]
          </span>
        );
      default:
        return null;
    }
  }
  function middleLayout(start: number, end: number) {
    const middle = [];
    let parts: PreviewLayoutPart[] = [];
    for (let index = start; index < end; index++) {
      const token = tokens[index]!;
      if (token.type === "hashtag" && !chips && !highlight) {
        parts.push(["hashtag", `#${token.tag}`]);
        continue;
      }
      const node = renderToken(token, index);
      if (node == null) continue;
      if (typeof node === "string") {
        parts.push(node);
      } else if (node.type === "a" && typeof node.props.children === "string") {
        parts.push(["link", node.props.children]);
      } else {
        // Preserve the original metrics for rich mentions, highlights and embeds.
        if (parts.length) middle.push(<PreviewLineLayout key={`layout-${index}`} parts={parts} />);
        middle.push(node);
        parts = [];
      }
    }
    if (parts.length) middle.push(<PreviewLineLayout key="end-layout" parts={parts} />);
    return middle;
  }
  const children = [];
  for (const [index, token] of tokens.entries()) {
    if (clampedPreview && remaining <= 0) {
      // WebKit can paint the final inline link beside the line-clamp ellipsis.
      // Keep that node (and any space after it), even when the middle is omitted.
      let trailingSpace = false;
      for (let end = tokens.length - 1; end >= index; end--) {
        const last = tokens[end]!;
        const text = last.type === "text" ? takePreviewText(last.value, 32)[0] : undefined;
        const node = renderToken(last, end, text);
        if (node == null) continue;
        if (text !== undefined && !text.trim()) {
          trailingSpace = true;
          continue;
        }
        // A trailing link can wrap across lines. WebKit only paints it beside
        // the ellipsis when its original line layout permits it.
        const needsLayout =
          typeof node !== "string" &&
          last.type !== "hashtag" &&
          !(
            node.type === "a" &&
            typeof node.props.children === "string" &&
            /^[a-z0-9._]+$/i.test(node.props.children)
          );
        children.push(needsLayout ? middleLayout(index, end) : " ", node);
        break;
      }
      if (trailingSpace) children.push(" ");
      break;
    }
    let previewText: string | undefined;
    if (clampedPreview && token.type === "text") {
      [previewText, remaining] = takePreviewText(token.value, remaining);
      if (remaining === 0 && index < tokens.length - 1) {
        // Later inline links can depend on wrapping in this text run.
        previewText = undefined;
      }
    }
    const node = renderToken(token, index, previewText);
    if (node == null) continue;
    children.push(node);
    if (clampedPreview && token.type !== "text") {
      // Count ordinary hashtag letters cheaply. Other link labels can collapse
      // to one glyph, so charge one and always include the complete link.
      remaining -=
        token.type === "hashtag" && /^[a-z0-9_]+$/i.test(token.tag) ? 1 + token.tag.length : 1;
    }
  }
  return <Tag className={`break-words ${SIZE_CLASS[size]} ${className}`}>{children}</Tag>;
}

/** Kind-1 body: headings are bold, quotes are quoted, markdown links are anchors. */
export function NoteBody({
  content,
  tags,
  className = "",
  resolution,
  hideLinkPreviewUrls,
  size = "list",
  highlightTerms,
  showQuotes = false,
  clampedPreview = false,
}: {
  content: string;
  tags?: unknown;
  className?: string;
  resolution?: NoteContentResolution;
  hideLinkPreviewUrls?: string[];
  size?: NoteContentSize;
  highlightTerms?: string[];
  showQuotes?: boolean;
  clampedPreview?: boolean;
}) {
  const blocks = splitNoteBlocks(content);
  return (
    <div className={`space-y-2 ${className}`}>
      {blocks.map((block, index) => {
        const tokens = tokenizeNoteContent(block.text, { tags });
        const body = (
          <NoteContent
            tokens={tokens}
            clampedPreview={clampedPreview && content.length > PREVIEW_CHARACTERS}
            showQuotes={showQuotes}
            resolution={resolution}
            hideLinkPreviewUrls={hideLinkPreviewUrls}
            size={size}
            highlightTerms={highlightTerms}
            as="div"
          />
        );
        if (block.kind === "heading") {
          return (
            <div key={index} className="font-semibold">
              {body}
            </div>
          );
        }
        if (block.kind === "quote") {
          return (
            <blockquote key={index} className="border-edge text-ink-soft border-l-2 pl-3">
              {body}
            </blockquote>
          );
        }
        return <div key={index}>{body}</div>;
      })}
    </div>
  );
}

/** Tokenize and render free-form UGC (bios, summaries) without quote cards. */
export function RichInlineText({
  text,
  tags,
  className = "",
  resolution,
  hideLinkPreviewUrls,
  as,
  chips = false,
}: {
  text: string;
  tags?: unknown;
  className?: string;
  resolution?: NoteContentResolution;
  hideLinkPreviewUrls?: string[];
  as?: "div" | "span";
  chips?: boolean;
}) {
  return (
    <NoteContent
      tokens={tokenizeNoteContent(text, { tags })}
      className={className}
      showQuotes={false}
      resolution={resolution}
      hideLinkPreviewUrls={hideLinkPreviewUrls}
      as={as}
      chips={chips}
    />
  );
}

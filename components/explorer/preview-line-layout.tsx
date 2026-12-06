"use client";

// Send the displayed labels once instead of serializing a React link and its
// destination for each offscreen token. React escapes every label as text.
export type PreviewLayoutPart = string | ["hashtag" | "link", string];

export function PreviewLineLayout({ parts }: { parts: PreviewLayoutPart[] }) {
  return (
    <span
      aria-hidden="true"
      className="contents [&_b]:font-medium [&_b]:whitespace-nowrap [&_i]:not-italic"
    >
      {parts.map((part, index) =>
        typeof part === "string" ? (
          part
        ) : part[0] === "hashtag" ? (
          <b key={index}>{part[1]}</b>
        ) : (
          <i key={index}>{part[1]}</i>
        )
      )}
    </span>
  );
}

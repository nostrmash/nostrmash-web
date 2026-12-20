"use client";

/* eslint-disable @next/next/no-img-element */

import { Dialog } from "@base-ui/react/dialog";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";

import { AppCspProvider } from "@/components/ui/csp-provider";
import { useBlossomImageSrc } from "@/hooks/use-blossom-image-src";

function subscribeNoop() {
  return () => {};
}

function useIsClient(): boolean {
  return useSyncExternalStore(
    subscribeNoop,
    () => true,
    () => false
  );
}

/** Scale a picture so it fills the stage on its longer side, including upscaling. */
export function fittedMediaSize(
  naturalWidth: number,
  naturalHeight: number,
  maxWidth: number,
  maxHeight: number
): { width: number; height: number } | null {
  if (
    !(naturalWidth > 0) ||
    !(naturalHeight > 0) ||
    !(maxWidth > 0) ||
    !(maxHeight > 0) ||
    !Number.isFinite(naturalWidth) ||
    !Number.isFinite(naturalHeight) ||
    !Number.isFinite(maxWidth) ||
    !Number.isFinite(maxHeight)
  ) {
    return null;
  }

  const scale = Math.min(maxWidth / naturalWidth, maxHeight / naturalHeight);
  return {
    width: Math.max(1, Math.floor(naturalWidth * scale)),
    height: Math.max(1, Math.floor(naturalHeight * scale)),
  };
}

export function ImageLightbox({
  src,
  alt,
  open,
  onClose,
  finalFocus,
}: {
  src: string;
  alt: string;
  open: boolean;
  onClose: () => void;
  finalFocus?: RefObject<HTMLElement | null>;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const isClient = useIsClient();
  const title = alt.trim() || "Enlarged image";
  const [fitted, setFitted] = useState<{
    src: string;
    size: { width: number; height: number };
  } | null>(null);
  const image = useBlossomImageSrc(src);
  const shownSrc = image.src ?? src;
  const fittedSize = fitted?.src === shownSrc ? fitted.size : null;
  const rememberFit = useCallback(
    (size: { width: number; height: number } | null) => {
      setFitted((current) => {
        if (
          size &&
          current?.src === shownSrc &&
          current.size.width === size.width &&
          current.size.height === size.height
        ) {
          return current;
        }
        return size ? { src: shownSrc, size } : null;
      });
    },
    [shownSrc]
  );

  useEffect(() => {
    if (!open) return;
    const frame = frameRef.current;
    if (!frame) return;

    const measure = () => {
      const img = imgRef.current;
      if (!img || img.naturalWidth <= 0 || img.naturalHeight <= 0) return;
      const bounds = frame.getBoundingClientRect();
      rememberFit(
        fittedMediaSize(img.naturalWidth, img.naturalHeight, bounds.width, bounds.height)
      );
    };

    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(frame);
    // A cached file can finish loading before React attaches onLoad.
    const img = imgRef.current;
    const frameId =
      img?.complete && img.naturalWidth > 0 ? window.requestAnimationFrame(measure) : null;
    return () => {
      if (frameId !== null) window.cancelAnimationFrame(frameId);
      observer?.disconnect();
    };
  }, [open, rememberFit]);

  if (!isClient) return null;

  return (
    <AppCspProvider>
      <Dialog.Root
        open={open}
        onOpenChange={(next) => {
          if (!next) onClose();
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop
            aria-label="Dismiss enlarged image"
            className="fixed inset-0 z-[120] bg-black/80 backdrop-blur-sm"
          />
          <Dialog.Popup
            initialFocus={closeRef}
            finalFocus={finalFocus}
            className="fixed inset-0 z-[120] outline-none"
            aria-label={title}
          >
            <Dialog.Title className="sr-only">{title}</Dialog.Title>
            <Dialog.Close
              ref={closeRef}
              aria-label="Close"
              className="nm-pressable focus-visible:ring-accent-soft/70 absolute top-4 right-4 z-10 inline-flex h-11 w-11 items-center justify-center rounded-xl text-white hover:bg-white/10 focus-visible:ring-2 focus-visible:outline-none"
            >
              <svg
                aria-hidden
                viewBox="0 0 24 24"
                className="h-5 w-5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
              >
                <path d="M6 6l12 12M18 6 6 18" />
              </svg>
            </Dialog.Close>
            <div ref={frameRef} className="pointer-events-none absolute inset-3 sm:inset-8">
              <img
                ref={imgRef}
                src={shownSrc}
                alt={alt}
                referrerPolicy="no-referrer"
                onLoad={() => {
                  image.onLoad();
                  const frame = frameRef.current;
                  const img = imgRef.current;
                  if (!frame || !img) return;
                  const bounds = frame.getBoundingClientRect();
                  rememberFit(
                    fittedMediaSize(
                      img.naturalWidth,
                      img.naturalHeight,
                      bounds.width,
                      bounds.height
                    )
                  );
                }}
                onError={image.onError}
                style={
                  fittedSize
                    ? {
                        width: fittedSize.width,
                        height: fittedSize.height,
                        maxWidth: "none",
                        maxHeight: "none",
                      }
                    : undefined
                }
                className={`absolute top-1/2 left-1/2 max-w-none -translate-x-1/2 -translate-y-1/2 rounded-lg ${
                  fittedSize || image.failed
                    ? "pointer-events-auto"
                    : "pointer-events-none opacity-0"
                }`}
              />
            </div>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </AppCspProvider>
  );
}

export function EnlargeableImage({
  src,
  alt,
  children,
  className = "",
  label,
  inert = false,
}: {
  src: string;
  alt: string;
  children: ReactNode;
  className?: string;
  label?: string;
  /** Off-screen carousel frames stay out of the tab order until they are current. */
  inert?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        inert={inert || undefined}
        onClick={() => setOpen(true)}
        aria-label={label ?? (alt.trim() ? `Enlarge ${alt}` : "Enlarge image")}
        className={`border-0 bg-transparent p-0 ${className}`.trim()}
      >
        {children}
      </button>
      <ImageLightbox
        key={src}
        src={src}
        alt={alt}
        open={open}
        finalFocus={triggerRef}
        onClose={() => {
          setOpen(false);
          triggerRef.current?.focus();
        }}
      />
    </>
  );
}

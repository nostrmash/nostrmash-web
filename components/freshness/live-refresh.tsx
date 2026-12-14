"use client";

import { useEffect, useRef, useState, useSyncExternalStore, useTransition } from "react";
import { useRouter } from "next/navigation";

/** Below this scroll offset a new payload can replace the list in place. */
const TOP_OF_PAGE_PX = 80;

function subscribeOnline(callback: () => void) {
  window.addEventListener("online", callback);
  window.addEventListener("offline", callback);
  return () => {
    window.removeEventListener("online", callback);
    window.removeEventListener("offline", callback);
  };
}

/** Refresh RSC payload while the tab is visible (matches ~60s server TTL). */
export function LiveRefresh({ intervalMs = 75_000 }: { intervalMs?: number }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [updateReady, setUpdateReady] = useState(false);
  const online = useSyncExternalStore(
    subscribeOnline,
    () => navigator.onLine,
    () => true
  );

  const lastInteraction = useRef(0);
  useEffect(() => {
    if (isPending) return;
    if (!lastInteraction.current) lastInteraction.current = Date.now();
    const active = () => {
      lastInteraction.current = Date.now();
    };
    window.addEventListener("pointerdown", active);
    window.addEventListener("keydown", active);
    window.addEventListener("focus", active);
    const tick = () => {
      if (Date.now() - lastInteraction.current > 5 * 60_000 || !document.hasFocus()) return;
      if (document.visibilityState !== "visible" || !navigator.onLine) return;
      if (window.scrollY <= TOP_OF_PAGE_PX) {
        setUpdateReady(false);
        startTransition(() => router.refresh());
        return;
      }
      setUpdateReady(true);
    };

    const timer = window.setInterval(tick, intervalMs);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("pointerdown", active);
      window.removeEventListener("keydown", active);
      window.removeEventListener("focus", active);
    };
  }, [intervalMs, isPending, router, startTransition]);

  if (!online) {
    return (
      <div
        role="status"
        className="border-edge/70 bg-surface/55 text-ink-muted rounded-xl border-l-2 border-l-[var(--accent-soft)] px-4 py-3 text-sm"
      >
        You&apos;re offline. Showing the last available Discover ranking.
      </div>
    );
  }

  if (isPending) {
    return (
      <div
        role="status"
        className="border-edge/80 bg-surface/95 text-ink-muted fixed right-4 bottom-4 z-40 flex items-center gap-2 rounded-full border px-3.5 py-2 text-xs shadow-lg backdrop-blur-lg sm:right-6 sm:bottom-6"
      >
        <span className="nm-live-dot" aria-hidden />
        Updating changed ranking signals…
      </div>
    );
  }

  if (updateReady) {
    return (
      <button
        type="button"
        onClick={() => {
          setUpdateReady(false);
          startTransition(() => router.refresh());
        }}
        className="border-edge/80 bg-surface/95 text-ink fixed right-4 bottom-4 z-40 inline-flex min-h-11 items-center gap-2 rounded-full border px-3.5 py-2 text-xs font-medium shadow-lg backdrop-blur-lg sm:right-6 sm:bottom-6"
      >
        <span className="nm-live-dot" aria-hidden />
        Updated
      </button>
    );
  }

  return null;
}

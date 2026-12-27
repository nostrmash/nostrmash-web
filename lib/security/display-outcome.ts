import { publicRenderSignal } from "./public-render-signal";

// The Worker and server components live in separate bundles. Only the Worker
// enrolls its existing document sample. The signal never leaves the isolate.
const key = Symbol.for("nostrmash.displaySample");
type Sample = { mode: "html" | "rsc"; primary?: true; qualified?: true };
type Context = typeof globalThis & { [key]?: WeakMap<AbortSignal, Sample> };

export function sampleDisplay(signal: AbortSignal, flight: boolean) {
  try {
    const target = globalThis as Context;
    const samples = (target[key] ??= new WeakMap());
    if (!samples.has(signal)) samples.set(signal, { mode: flight ? "rsc" : "html" });
  } catch {
    // Leave the render unsampled if the registry is unavailable.
  }
}

const primary = ["content", "with_notice", "error_panel", "no_primary", "not_found"] as const;
const qualified = ["ready", "pending", "stale", "unknown", "unavailable"] as const;

export function recordDisplay(
  ...args:
    | [surface: "note" | "profile", outcome: (typeof primary)[number]]
    | [surface: "qualified", outcome: (typeof qualified)[number]]
) {
  try {
    const signal = publicRenderSignal();
    if (!signal || signal.aborted) return;
    const sample = (globalThis as Context)[key]?.get(signal);
    if (!sample) return;
    const [surface, outcome] = args;
    if (surface === "qualified") {
      if (sample.qualified || !qualified.includes(outcome)) return;
      sample.qualified = true;
    } else {
      if (surface !== "note" && surface !== "profile") return;
      if (sample.primary || !primary.includes(outcome)) return;
      sample.primary = true;
    }
    // A component branch is not evidence that the browser received the body.
    console.log({ message: "display_outcome", surface, outcome, mode: sample.mode });
  } catch {
    // Diagnostic output must never change the selected view.
  }
}

export function primaryDisplay(hasPrimary: boolean, hasError: boolean) {
  if (hasPrimary) return hasError ? "with_notice" : "content";
  return hasError ? "error_panel" : "no_primary";
}

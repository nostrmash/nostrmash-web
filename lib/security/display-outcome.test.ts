import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, expect, it, vi } from "vitest";
import { primaryDisplay, recordDisplay, sampleDisplay } from "./display-outcome";
import { PUBLIC_RENDER_SIGNAL } from "./public-render-signal";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("distinguishes content, notices, missing panels and empty decisions", () => {
  expect(primaryDisplay(true, false)).toBe("content");
  expect(primaryDisplay(true, true)).toBe("with_notice");
  expect(primaryDisplay(false, true)).toBe("error_panel");
  expect(primaryDisplay(false, false)).toBe("no_primary");
});

it("keeps overlapping server render samples separate across bundles", async () => {
  const sink = vi.spyOn(console, "log").mockImplementation(() => {});
  const renders = new AsyncLocalStorage<AbortSignal>();
  vi.stubGlobal(PUBLIC_RENDER_SIGNAL, () => renders.getStore());
  const a = new AbortController();
  const b = new AbortController();
  sampleDisplay(a.signal, false);
  sampleDisplay(b.signal, true);
  vi.resetModules();
  const other = await import("./display-outcome");
  await Promise.all([
    renders.run(a.signal, async () => {
      other.recordDisplay("profile", "with_notice");
      await Promise.resolve();
      sampleDisplay(a.signal, true);
      other.recordDisplay("profile", "content");
      other.recordDisplay("qualified", "pending");
      other.recordDisplay("qualified", "ready");
    }),
    renders.run(b.signal, async () => {
      other.recordDisplay("note", "error_panel");
      await Promise.resolve();
      other.recordDisplay("note", "not_found");
    }),
  ]);
  expect(sink.mock.calls).toEqual([
    [{ message: "display_outcome", surface: "profile", outcome: "with_notice", mode: "html" }],
    [{ message: "display_outcome", surface: "note", outcome: "error_panel", mode: "rsc" }],
    [{ message: "display_outcome", surface: "qualified", outcome: "pending", mode: "html" }],
  ]);
});

it("ignores unsupported values, unsampled, missing and canceled renders", () => {
  const sink = vi.spyOn(console, "log").mockImplementation(() => {});
  const a = new AbortController();
  vi.stubGlobal(PUBLIC_RENDER_SIGNAL, () => undefined);
  recordDisplay("profile", "not_found");
  vi.stubGlobal(PUBLIC_RENDER_SIGNAL, () => a.signal);
  recordDisplay("profile", "content");
  sampleDisplay(a.signal, false);
  // @ts-expect-error Reject untrusted values at runtime too.
  recordDisplay("profile", "private");
  // @ts-expect-error Reject unknown surfaces.
  recordDisplay("private", "content");
  // @ts-expect-error Reject malformed qualification.
  recordDisplay("qualified", "1234");
  a.abort();
  recordDisplay("qualified", "ready");
  expect(sink).not.toHaveBeenCalled();
});

it("cannot interrupt a render on a logging error", () => {
  const a = new AbortController();
  vi.stubGlobal(PUBLIC_RENDER_SIGNAL, () => a.signal);
  sampleDisplay(a.signal, false);
  const sink = vi.spyOn(console, "log").mockImplementation(() => {
    throw Error("offline");
  });
  expect(() => recordDisplay("qualified", "unavailable")).not.toThrow();
  expect(sink).toHaveBeenCalledOnce();
});

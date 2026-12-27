import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { sampleDisplay } from "@/lib/security/display-outcome";
import { PUBLIC_RENDER_SIGNAL } from "@/lib/security/public-render-signal";
import { fetchApiJson } from "@/lib/api/http";
import { ProfileAudience } from "./profile-audience";

vi.mock("@/lib/api/http", () => ({ fetchApiJson: vi.fn() }));

const read = vi.mocked(fetchApiJson);
const pubkey = "a".repeat(64);

describe("versioned profile audience", () => {
  beforeEach(() => read.mockReset());

  it("keeps observed zero distinct from pending qualification", async () => {
    read.mockResolvedValue({
      version: "local-audience-v1",
      observed: { status: "ready", count: 0, computed_at: "2026-12-13T10:00:00Z" },
      qualified: { status: "pending" },
    });
    render(await ProfileAudience({ pubkey }));
    expect(screen.getByText("Observed followers")).toBeInTheDocument();
    expect(screen.getByText("0")).toBeInTheDocument();
    expect(screen.getByText("Updating")).toBeInTheDocument();
    expect(screen.getByText("2026-12-13 10:00 UTC")).toBeInTheDocument();
    expect(read).toHaveBeenCalledWith(`/api/v1/profiles/${pubkey}/audience`, {
      cacheClass: "requestTime",
      timeoutMs: 1200,
    });
  });

  it("leaves missing evidence and a stale value without invented counts", async () => {
    read.mockResolvedValue({
      version: "local-audience-v1",
      observed: { status: "unknown" },
      qualified: { status: "stale" },
    });
    render(await ProfileAudience({ pubkey }));
    expect(screen.getAllByText("Unknown")).toHaveLength(2);
    expect(screen.getByText("Out of date")).toBeInTheDocument();
    expect(screen.queryByText("0")).not.toBeInTheDocument();
  });

  it("handles an unavailable backend without substituting a legacy count", async () => {
    read.mockImplementationOnce(async () => {
      throw new Error("unavailable");
    });
    render(await ProfileAudience({ pubkey }));
    expect(screen.getAllByText("Unavailable")).toHaveLength(3);
    expect(screen.queryByText("0")).not.toBeInTheDocument();
  });

  const ready = {
    status: "ready",
    count: 0,
    generation: 3,
    policy: "local-qualified-genuine-v1/1/scope/seeds",
    observed_at: "2025-01-01T10:00:00Z",
    computed_at: "2025-01-01T10:03:00Z",
    expires_at: "2099-01-01T12:00:00Z",
  };
  it.each([
    [ready, "ready"],
    [{ ...ready, expires_at: "2025-01-01T11:00:00Z" }, "stale"],
    [{ ...ready, count: 8 }, "unavailable"],
    [{ status: "pending" }, "pending"],
    [{ status: "unknown" }, "unknown"],
  ] as const)("samples the validated display status %j", async (qualified, outcome) => {
    const signal = new AbortController().signal;
    const sink = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubGlobal(PUBLIC_RENDER_SIGNAL, () => signal);
    try {
      sampleDisplay(signal, false);
      read.mockResolvedValue({
        version: "local-audience-v1",
        observed: { status: "ready", count: 7 },
        qualified,
      });
      await ProfileAudience({ pubkey });
      expect(sink.mock.calls).toEqual([
        [{ message: "display_outcome", surface: "qualified", outcome, mode: "html" }],
      ]);
    } finally {
      sink.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("shows a known empty outgoing list and a qualified zero independently", async () => {
    read.mockResolvedValue({
      version: "local-audience-v1",
      observed: { status: "ready", count: 7 },
      qualified: ready,
      follows: 0,
    });
    render(await ProfileAudience({ pubkey }));
    expect(screen.getAllByText("0")).toHaveLength(2);
    expect(screen.getByText("2025-01-01 10:03 UTC")).toBeInTheDocument();
  });
  it.each([
    [{ ...ready, expires_at: "2025-01-01T11:00:00Z" }, "Out of date"],
    [{ ...ready, generation: undefined }, "Unavailable"],
    [{ ...ready, count: 8 }, "Unavailable"],
    [{ ...ready, policy: "another-policy" }, "Unavailable"],
    [{ status: "pending", count: 0 }, "Unavailable"],
  ] as const)("isolates invalid qualification %j", async (qualified, label) => {
    read.mockResolvedValue({
      version: "local-audience-v1",
      observed: { status: "ready", count: 7 },
      qualified,
    });
    render(await ProfileAudience({ pubkey }));
    expect(screen.getByText("7")).toBeInTheDocument();
    expect(screen.getByText(label)).toBeInTheDocument();
    expect(screen.getByText("Unknown")).toBeInTheDocument();
    expect(screen.queryByText("0")).not.toBeInTheDocument();
  });
});

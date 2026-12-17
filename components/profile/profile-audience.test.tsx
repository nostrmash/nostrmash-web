import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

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
    expect(screen.getByText("2026-12-13 UTC")).toBeInTheDocument();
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
    expect(screen.getByText("Unknown")).toBeInTheDocument();
    expect(screen.getByText("Out of date")).toBeInTheDocument();
    expect(screen.queryByText("0")).not.toBeInTheDocument();
  });

  it("handles an unavailable backend without substituting a legacy count", async () => {
    read.mockImplementationOnce(async () => {
      throw new Error("unavailable");
    });
    render(await ProfileAudience({ pubkey }));
    expect(screen.getAllByText("Unavailable")).toHaveLength(2);
    expect(screen.queryByText("0")).not.toBeInTheDocument();
  });
});

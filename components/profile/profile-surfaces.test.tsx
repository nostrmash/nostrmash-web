import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ProfileSurfacePanel } from "@/components/profile/profile-surfaces";
import { getAuthorAnalyticsSummary } from "@/lib/api/endpoints";

vi.mock("@/lib/api/endpoints", () => ({ getAuthorAnalyticsSummary: vi.fn() }));

describe("follow graph metrics", () => {
  it("explains the existing activity ratio using the local audience denominator", async () => {
    vi.mocked(getAuthorAnalyticsSummary).mockResolvedValue({
      graph: { ghost_follower_bps: 4200 },
      net_follower_change_7d: 4,
    });

    render(await ProfileSurfacePanel({ tab: "graph", pubkey: "a".repeat(64) }));

    expect(screen.getByText("No recent indexed activity")).toBeInTheDocument();
    expect(screen.getByText("42%")).toBeInTheDocument();
    expect(screen.getByText(/including missing activity records/)).toBeInTheDocument();
    expect(screen.getByText(/newly indexed lists can affect this figure/i)).toBeInTheDocument();
  });
});

import { describe, expect, it, vi } from "vitest";

import { getDeploymentCapabilities } from "@/lib/api/deployment-capability";
import * as http from "@/lib/api/http";

vi.mock("@/lib/api/http", async (importOriginal) => ({
  ...(await importOriginal<typeof http>()),
  fetchApiJson: vi.fn(),
}));

describe("deployment capabilities", () => {
  it("preserves partial coverage and disabled features", async () => {
    const features = {
      search_and_discovery: { support: "supported", coverage: "partial" },
      communities: { support: "unsupported", coverage: "unknown" },
    };
    vi.mocked(http.fetchApiJson).mockResolvedValueOnce({ version: 1, features });
    await expect(getDeploymentCapabilities()).resolves.toEqual({ outcome: "reported", features });
    expect(http.fetchApiJson).toHaveBeenLastCalledWith("/api/v1/capabilities", { timeoutMs: 1200 });
  });

  it("treats a new contract version as unknown", async () => {
    vi.mocked(http.fetchApiJson).mockResolvedValueOnce({ version: 2, features: {} });
    await expect(getDeploymentCapabilities()).resolves.toEqual({ outcome: "unknown" });
  });

  it.each(["available", "unknown", "outside_retained_window", "empty"])(
    "keeps %s distinct in the public capability report",
    async (coverage) => {
      const features = {
        network_statistics: { support: "supported", coverage },
        search_and_discovery: { support: "temporarily_unavailable", coverage: "unknown" },
      };
      vi.mocked(http.fetchApiJson).mockResolvedValueOnce({ version: 1, features });
      await expect(getDeploymentCapabilities()).resolves.toEqual({ outcome: "reported", features });
    }
  );

  it.each([
    [404, "unknown"],
    [503, "temporarily_unavailable"],
  ])("separates status %s from empty coverage", async (status, outcome) => {
    vi.mocked(http.fetchApiJson).mockRejectedValueOnce(
      new http.ApiError({ status, message: "test fixture", path: "/api/v1/capabilities" })
    );
    await expect(getDeploymentCapabilities()).resolves.toEqual({ outcome });
  });
});

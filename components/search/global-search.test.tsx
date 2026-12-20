import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    refresh: vi.fn(),
    prefetch: vi.fn(),
  }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
}));

import { GlobalSearch } from "@/components/search/global-search";

describe("GlobalSearch mobile overlay", () => {
  it("opens a labelled dialog, focuses search, and restores the trigger on Escape", async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      "matchMedia",
      vi.fn().mockReturnValue({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })
    );
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ profiles: [], hashtags: [] }),
      })
    );

    render(<GlobalSearch />);
    const trigger = screen.getByRole("button", { name: "Open search" });
    await user.click(trigger);

    const dialog = screen.getByRole("dialog", { name: "Search NostrMash" });
    expect(dialog).toBeVisible();
    expect(dialog.querySelector("input")).toHaveFocus();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Search NostrMash" })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });
});

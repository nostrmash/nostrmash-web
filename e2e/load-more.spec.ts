import { expect, test } from "@playwright/test";

test.describe("hashtag notes Show more", () => {
  test("appends every page in place without scrolling to the top", async ({ page }) => {
    await page.goto("/hashtags/nostr/notes");

    const showMore = page.getByRole("button", { name: /show more notes/i });
    await expect(showMore).toBeVisible();

    // The mock serves a chain of pages 2..5; click through all of them and
    // assert the scroll position survives every append, not just the first.
    for (let pageNumber = 2; pageNumber <= 5; pageNumber += 1) {
      await showMore.scrollIntoViewIfNeeded();
      const scrollBefore = await page.evaluate(() => window.scrollY);

      await showMore.click();
      await expect(page.getByText(`Mock hashtag pagination page ${pageNumber}`)).toBeVisible();

      const scrollAfter = await page.evaluate(() => window.scrollY);
      expect(
        Math.abs(scrollAfter - scrollBefore),
        `scroll jumped on append of page ${pageNumber}`
      ).toBeLessThan(200);
    }

    // First-page content is still present above the appended chunks, the
    // URL never changed, and the exhausted cursor hides the button.
    await expect(page.getByText(/hello/i).first()).toBeVisible();
    expect(page.url()).toContain("/hashtags/nostr/notes");
    await expect(showMore).toBeHidden();
  });
});

test.describe("keyboard pagination without JavaScript", () => {
  test.use({ javaScriptEnabled: false });
  for (const [section, path, nextPage] of [
    ["notes", "/hashtags/nostr/notes", "Mock hashtag pagination page 2"],
    ["reactions", `/profiles/${"b".repeat(64)}?tab=reactions`, "Mock reactions page two"],
  ] as const) {
    test(`continues ${section} through the visible link`, async ({ page }) => {
      await page.goto(path);
      const link = page.getByRole("link", { name: `Continue ${section}`, exact: true });
      await expect(link).toBeVisible();
      await link.focus();
      await link.press("Enter");
      await expect(page.getByText(nextPage).first()).toBeVisible();
      await expect(page).toHaveURL(/cursor=/);
    });
  }
});

test("hashtag notes link to related topics and the full list starts at page one", async ({
  page,
}) => {
  await page.goto("/hashtags/nostr/notes");
  await expect(page.getByRole("heading", { name: "#nostr notes", exact: true })).toBeVisible();
  const related = page.getByRole("link", { name: "See related hashtags" });
  await expect(related).toHaveAttribute("href", "/hashtags/nostr#related-hashtags");
  await related.click();
  await expect(page.getByRole("heading", { name: "Related hashtags" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open all hashtag notes" })).toHaveAttribute(
    "href",
    "/hashtags/nostr/notes"
  );
});

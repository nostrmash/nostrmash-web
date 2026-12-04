import { expect, test } from "@playwright/test";

test("Popular Relays follows scope navigation and keeps only the selected ranking", async ({
  page,
}) => {
  await page.goto("/relays/popular");
  const selector = page.getByRole("navigation", { name: "Relay adoption scope" });
  await expect(selector.getByRole("link", { name: "Public relays" })).toHaveAttribute(
    "aria-current",
    "page"
  );
  await expect(page.getByRole("link", { name: "public-adoption.example" })).toBeVisible();
  await expect(page.getByText("Accounts listing this relay", { exact: false })).toBeVisible();

  await selector.getByRole("link", { name: "Public inbox" }).click();
  await selector.getByRole("link", { name: "DM inbox" }).click();
  await expect(page).toHaveURL(/scope=dm_inbox$/);
  await expect(selector.getByRole("link", { name: "DM inbox" })).toHaveAttribute(
    "aria-current",
    "page"
  );
  await expect(page.getByRole("link", { name: "dm-adoption.example" })).toBeVisible();

  await selector.getByRole("link", { name: "Public outbox" }).click();
  await expect(page.getByRole("link", { name: "outbox-adoption.example" })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("link", { name: "dm-adoption.example" })).toBeVisible();
  await expect(page.getByRole("link", { name: "inbox-adoption.example" })).toHaveCount(0);
});

import { expect, test } from "@playwright/test";

import { encodeNevent } from "../lib/nostr/nip19";

const FOCAL_ID = "a".repeat(64);
const AUTHOR_PK = "b".repeat(64);

test.describe("product + SEO surfaces", () => {
  test("robots and sitemap respond", async ({ request }) => {
    const robots = await request.get("/robots.txt");
    expect(robots.ok()).toBeTruthy();
    const robotsBody = await robots.text();
    expect(robotsBody).toMatch(/Sitemap:/i);

    const sitemap = await request.get("/sitemap.xml");
    expect(sitemap.ok()).toBeTruthy();
    const sitemapBody = await sitemap.text();
    expect(sitemapBody).toContain("<urlset");
  });

  for (const path of [
    "/",
    "/search",
    "/trending/notes",
    "/relays",
    "/relays/health",
    "/relays/popular",
    "/about",
    "/developers",
  ]) {
    test(`sitemap page ${path} declares its own canonical URL`, async ({ page, baseURL }) => {
      await page.goto(path);
      const canonical = page.locator('link[rel="canonical"]');
      await expect(canonical).toHaveCount(1);
      await expect(canonical).toHaveJSProperty("href", new URL(path, baseURL).href);
    });
  }

  test("trending notes RSS feed returns items", async ({ request }) => {
    const feed = await request.get("/feeds/trending-notes.xml");
    expect(feed.ok()).toBeTruthy();
    expect(feed.headers()["content-type"] ?? "").toMatch(/rss|xml/i);
    const body = await feed.text();
    expect(body).toContain("<rss");
    expect(body).toContain("<channel>");
    expect(body).toContain("<item>");
    expect(body).toContain(`/notes/${FOCAL_ID}`);
  });

  test("oEmbed endpoint returns iframe HTML", async ({ request, baseURL }) => {
    const noteUrl = `${baseURL}/notes/${FOCAL_ID}`;
    const response = await request.get(`/api/oembed?url=${encodeURIComponent(noteUrl)}`);
    expect(response.ok()).toBeTruthy();
    const json = await response.json();
    expect(json.type).toBe("rich");
    expect(String(json.html)).toContain(`/embed/notes/${FOCAL_ID}`);
  });

  test("note page linkifies content and exposes share/OG/JSON-LD", async ({ page }) => {
    await page.goto(`/notes/${FOCAL_ID}`);

    await expect(page.getByRole("button", { name: /^Share$/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /copy nevent/i })).toBeVisible();
    await expect(page.getByRole("link", { name: "#nostr" }).first()).toHaveAttribute(
      "href",
      "/hashtags/nostr"
    );
    await expect(page.getByRole("link", { name: /example\.com/i }).first()).toBeVisible();
    await expect(page.locator('a[href*="/profiles/"]').first()).toBeVisible();

    const ogTitle = page.locator('meta[property="og:title"]');
    await expect(ogTitle).toHaveCount(1);
    await expect(page.locator('link[rel="canonical"]')).toHaveCount(1);

    const jsonLd = page.locator('script[type="application/ld+json"]');
    await expect(jsonLd.first()).toBeAttached();
    const parsed = JSON.parse((await jsonLd.first().textContent()) ?? "{}");
    expect(parsed["@type"]).toBe("SocialMediaPosting");
  });

  test("profile page exposes Person JSON-LD and actions", async ({ page, request }) => {
    await page.goto(`/profiles/${AUTHOR_PK}`);
    const openMenu = page.getByTestId("entity-actions-menu");
    await openMenu.locator("summary").click();
    await expect(openMenu.getByRole("button", { name: /^Share$/ })).toBeVisible();
    await expect(openMenu.getByRole("button", { name: /copy npub/i })).toBeVisible();
    // Protocol identifiers live in a single merged disclosure. The unix
    // timestamp stays on the title; the visible value is the calendar date.
    await page.getByText("Identity and protocol details", { exact: true }).click();
    await expect(page.getByText("Metadata updated", { exact: true })).toBeVisible();
    await expect(page.getByText("2026-09-11", { exact: true })).toHaveAttribute(
      "title",
      "1789138347"
    );

    const jsonLd = page.locator('script[type="application/ld+json"]');
    await expect(jsonLd.first()).toBeAttached();
    const parsed = JSON.parse((await jsonLd.first().textContent()) ?? "{}");
    expect(parsed["@type"]).toBe("Person");

    // RSS alternate must point at a route that actually exists.
    const rssHref = await page
      .locator('link[rel="alternate"][type="application/rss+xml"]')
      .first()
      .getAttribute("href");
    expect(rssHref).toMatch(new RegExp(`/feeds/profiles/${AUTHOR_PK}/xml$`));
    const feed = await request.get(rssHref!);
    expect(feed.ok()).toBeTruthy();
    expect(await feed.text()).toContain("<rss");

    // OG image renders the richer card (avatar/stat row) as a PNG.
    const og = await request.get(`/profiles/${AUTHOR_PK}/opengraph-image`);
    expect(og.ok()).toBeTruthy();
    expect(og.headers()["content-type"] ?? "").toMatch(/image\/png/);
  });

  test("embed page renders note without site nav chrome", async ({ page }) => {
    await page.goto(`/embed/notes/${FOCAL_ID}`);
    await expect(page.getByText(/hello/i)).toBeVisible();
    await expect(page.getByRole("navigation")).toHaveCount(0);
  });

  test("shared note keeps relay hints through search and embed navigation", async ({
    page,
    baseURL,
  }) => {
    const nevent = encodeNevent({
      id: FOCAL_ID,
      author: AUTHOR_PK,
      relays: ["wss://relay.example"],
    })!;
    const noteUrl = new URL(`/notes/${nevent}`, baseURL).href;
    const embedUrl = new URL(`/embed/notes/${nevent}`, baseURL).href;

    await page.goto(`/search?q=${encodeURIComponent(`nostr:${nevent}`)}`);
    await expect(page).toHaveURL(noteUrl);
    await expect(page.locator('link[rel="canonical"]')).toHaveJSProperty(
      "href",
      new URL(`/notes/${FOCAL_ID}`, baseURL).href
    );
    await expect(page.getByRole("link", { name: "Open in client" })).toHaveAttribute(
      "href",
      `nostr:${nevent}`
    );
    await page.getByText("Embed", { exact: true }).click();
    await expect(page.locator("pre", { hasText: embedUrl })).toBeVisible();

    await page.goto(embedUrl);
    await expect(page.getByRole("link", { name: "Open on NostrMash" })).toHaveAttribute(
      "href",
      noteUrl
    );
  });
});

#!/usr/bin/env node
// Captures deterministic Explorer screenshots for review. Artifacts are not committed.
// Uses the local mock API and a production Next server. Does not talk to production.

import { execFileSync, spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, webkit, firefox } from "@playwright/test";

const outDir = process.env.SCREENSHOT_DIR || "artifacts/visual-evidence";
const phase = process.env.SCREENSHOT_PHASE === "before" ? "before" : "after";
const baseURL = process.env.PLAYWRIGHT_BASE_URL || "http://127.0.0.1:3000";
const clock = "2026-12-20T12:00:00Z";
const browsers = (process.env.VISUAL_BROWSERS || "chromium,webkit")
  .split(",")
  .map((name) => name.trim())
  .filter(Boolean);

const FOCAL_ID = "a".repeat(64);
const AUTHOR_PK = "b".repeat(64);
const REPLY_A_ID = "2".repeat(64);

const VIEWPORTS = [
  { id: "desktop", width: 1440, height: 900 },
  { id: "tablet", width: 768, height: 1024 },
  { id: "mobile", width: 390, height: 844 },
];

const VIEWS = [
  { group: "Discover", id: "discover", path: "/" },
  { group: "Discover", id: "trending-notes", path: "/trending/notes" },
  { group: "Search", id: "search", path: "/search?q=bitcoin&tab=all" },
  { group: "Search", id: "search-empty", path: "/search?q=fixture-cold-corpus" },
  {
    group: "Search",
    id: "search-unavailable",
    path: "/search?tab=notes&q=fixture-cold-unavailable",
  },
  { group: "Notes", id: "note", path: `/notes/${FOCAL_ID}` },
  { group: "Notes", id: "thread", path: `/notes/${REPLY_A_ID}` },
  { group: "Profiles", id: "profile", path: `/profiles/${AUTHOR_PK}` },
  { group: "Profiles", id: "profile-missing", path: `/profiles/${"d".repeat(64)}` },
  { group: "Relays", id: "relays", path: "/relays" },
  { group: "Stats", id: "stats", path: "/stats" },
  { group: "Relay Manager", id: "relay-manager", path: "/relays/manager" },
];

function git(args) {
  try {
    return execFileSync("git", args, { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

async function waitFor(url, timeoutMs = 60_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.ok || response.status === 404) return;
    } catch {
      // still starting
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function launch(name) {
  if (name === "chromium") return chromium.launch();
  if (name === "webkit") return webkit.launch();
  if (name === "firefox") return firefox.launch();
  throw new Error(`Unsupported browser ${name}`);
}

async function preparePage(browserName, browser, viewport, theme) {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    colorScheme: theme,
    locale: "en-US",
    timezoneId: "UTC",
    reducedMotion: "reduce",
  });
  // Production CSP includes upgrade-insecure-requests. Playwright WebKit and
  // Firefox then request local assets over HTTPS, which this HTTP server cannot
  // serve. Rewrite those upgraded same-origin requests back to HTTP.
  const origin = new URL(baseURL);
  if (origin.protocol === "http:" && browserName !== "chromium") {
    await context.route(`https://${origin.host}/**`, async (route) => {
      const request = route.request();
      const response = await fetch(request.url().replace(/^https:/, "http:"), {
        method: request.method(),
        headers: request.headers(),
        redirect: "manual",
      });
      const headers = {};
      response.headers.forEach((value, key) => {
        headers[key] = value;
      });
      await route.fulfill({
        status: response.status,
        headers,
        body: Buffer.from(await response.arrayBuffer()),
      });
    });
  }
  const page = await context.newPage();
  await page.clock.install({ time: new Date(clock) });
  await page.addInitScript((nextTheme) => {
    localStorage.setItem("theme", nextTheme);
  }, theme);
  return { context, page };
}

async function applyTheme(page, theme) {
  await page.evaluate((nextTheme) => {
    if (nextTheme === "light") document.documentElement.setAttribute("data-theme", "light");
    else document.documentElement.removeAttribute("data-theme");
  }, theme);
}

async function openView(page, path) {
  await page.goto(baseURL + path, { waitUntil: "networkidle", timeout: 60_000 });
  await page
    .locator("[aria-busy='true'], .animate-pulse, .nm-skeleton")
    .first()
    .waitFor({ state: "hidden", timeout: 8_000 })
    .catch(() => {});
}

async function capture(browserName, browser, view, viewport, theme) {
  const { context, page } = await preparePage(browserName, browser, viewport, theme);
  await openView(page, view.path);
  await applyTheme(page, theme);
  const id = `${view.id}-${theme}-${viewport.id}-${browserName}`;
  const file = join(phase, `${id}.png`);
  await page.screenshot({ path: join(outDir, file), fullPage: true, animations: "disabled" });
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1
  );
  await context.close();
  return {
    group: view.group,
    id,
    page: view.path,
    theme,
    viewport: [viewport.width, viewport.height],
    browser: browserName,
    file,
    problem: overflow ? "horizontal overflow" : null,
  };
}

async function captureInteractive(browserName, browser) {
  const views = [];
  const viewport = { id: "mobile", width: 390, height: 844 };

  {
    const { context, page } = await preparePage(browserName, browser, viewport, "dark");
    await openView(page, "/");
    await applyTheme(page, "dark");
    await page.getByRole("button", { name: "Open search" }).click();
    await page.getByRole("dialog", { name: "Search NostrMash" }).waitFor();
    const file = join(phase, `mobile-search-dialog-${browserName}.png`);
    await page.screenshot({ path: join(outDir, file), animations: "disabled" });
    views.push({
      group: "Interactive",
      id: `mobile-search-dialog-${browserName}`,
      page: "/",
      theme: "dark",
      viewport: [viewport.width, viewport.height],
      browser: browserName,
      file,
      state: "mobile search dialog",
    });
    await context.close();
  }

  {
    const { context, page } = await preparePage(browserName, browser, viewport, "dark");
    await openView(page, `/notes/${REPLY_A_ID}`);
    await applyTheme(page, "dark");
    const enlarge = page.getByRole("button", { name: /enlarge/i }).first();
    if (await enlarge.count()) {
      await enlarge.click();
      await page.getByRole("dialog").waitFor();
      const file = join(phase, `lightbox-${browserName}.png`);
      await page.screenshot({ path: join(outDir, file), animations: "disabled" });
      views.push({
        group: "Interactive",
        id: `lightbox-${browserName}`,
        page: `/notes/${REPLY_A_ID}`,
        theme: "dark",
        viewport: [viewport.width, viewport.height],
        browser: browserName,
        file,
        state: "image lightbox",
      });
    }
    await context.close();
  }

  {
    const { context, page } = await preparePage(browserName, browser, viewport, "dark");
    await openView(page, `/profiles/${AUTHOR_PK}`);
    await applyTheme(page, "dark");
    const overflow = page.getByTestId("tab-overflow-menu");
    try {
      await overflow.waitFor({ timeout: 5_000 });
      await overflow.locator("summary").click();
      const file = join(phase, `tab-overflow-menu-${browserName}.png`);
      await page.screenshot({ path: join(outDir, file), animations: "disabled" });
      views.push({
        group: "Interactive",
        id: `tab-overflow-menu-${browserName}`,
        page: `/profiles/${AUTHOR_PK}`,
        theme: "dark",
        viewport: [viewport.width, viewport.height],
        browser: browserName,
        file,
        state: "tab overflow menu",
      });
    } catch {
      // The mock profile currently keeps every activity tab visible.
    }
    await context.close();
  }

  return views;
}

const children = [];
try {
  if (!process.env.VISUAL_REUSE_SERVER) {
    children.push(
      spawn("node", ["e2e/mock-api.mjs"], { stdio: "ignore", env: process.env, detached: true })
    );
    await waitFor("http://127.0.0.1:8080/healthz");
    children.push(
      spawn("pnpm", ["start"], {
        stdio: "ignore",
        detached: true,
        env: {
          ...process.env,
          PORT: "3000",
          NOSTRMASH_API_BASE_URL: "http://127.0.0.1:8080",
          NEXT_PUBLIC_SITE_URL: baseURL,
        },
      })
    );
    await waitFor(baseURL);
  }

  await mkdir(join(outDir, phase), { recursive: true });
  const views = [];
  const problems = [];
  const browserVersions = {};
  for (const browserName of browsers) {
    let browser;
    try {
      browser = await launch(browserName);
    } catch (error) {
      problems.push(
        `${browserName} unavailable: ${error instanceof Error ? error.message : error}`
      );
      continue;
    }
    try {
      browserVersions[browserName] = browser.version();
      for (const theme of ["dark", "light"]) {
        for (const viewport of VIEWPORTS) {
          for (const view of VIEWS) {
            const captured = await capture(browserName, browser, view, viewport, theme);
            views.push(captured);
            if (captured.problem) problems.push(`${captured.id}: ${captured.problem}`);
          }
        }
      }
      views.push(...(await captureInteractive(browserName, browser)));
    } finally {
      await browser.close();
    }
  }

  const index = {
    commit: git(["rev-parse", "HEAD"]),
    dirty: Boolean(git(["status", "--porcelain"])),
    phase,
    clock,
    browsers,
    browserVersions,
    views,
    problems,
  };
  await writeFile(join(outDir, `${phase}-index.json`), JSON.stringify(index, null, 2));
  await writeFile(join(outDir, "index.json"), JSON.stringify(index, null, 2));
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exitCode = 1;
  } else {
    console.log(`Wrote ${views.length} ${phase} views to ${outDir}`);
  }
} finally {
  for (const child of children) {
    if (!child.pid) continue;
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      // The child may already have exited, or it may not lead a process group.
    }
    try {
      child.kill("SIGTERM");
    } catch {
      // Ignore a second shutdown attempt.
    }
  }
}

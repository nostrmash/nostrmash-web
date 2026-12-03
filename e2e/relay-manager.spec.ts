import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { schnorr } from "@noble/curves/secp256k1";
import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { decrypt, encrypt, getConversationKey } from "nostr-tools/nip44";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";

import type { SignedEvent, UnsignedEvent } from "../lib/api/schemas/relay-manager";
import { readbackRelays } from "./relay-manager-readback.mjs";
import {
  currentRelay,
  customOutbox,
  fixtureAccounts,
  fixtureDeletion,
  fixtureLegacy,
  fixtureSource,
  managerPubkey,
  matchesFixtureFilter,
  nextRelay,
  readOnlyPubkey,
  sharedOutbox,
  signFixture,
  sourceEvent,
} from "./relay-manager-fixture.mjs";

type TestPage = Window & { signRelayTest: (event: UnsignedEvent) => Promise<SignedEvent> };

async function connectFixtureSigner(
  page: Page,
  options?: {
    afterSign?: () => void | Promise<void>;
    signerPubkey?: string;
    sign?: (event: UnsignedEvent) => SignedEvent;
  }
) {
  const signed: UnsignedEvent[] = [];
  await page.exposeFunction("signRelayTest", async (event: UnsignedEvent) => {
    signed.push(event);
    await options?.afterSign?.();
    return (options?.sign ?? signFixture)(event);
  });
  await page.addInitScript((pubkey) => {
    const browser = window as unknown as TestPage;
    Object.defineProperty(browser, "nostr", {
      value: {
        getPublicKey: async () => pubkey,
        signEvent: (event: UnsignedEvent) => browser.signRelayTest(event),
      },
    });
  }, options?.signerPubkey ?? managerPubkey);
  return signed;
}

async function inspect(page: Page, pubkey: string) {
  const input = page.getByRole("textbox", { name: /inspect .*account/i });
  if (!(await input.isVisible())) {
    const lookup = page.getByText("Inspect a public account", { exact: true });
    if (await lookup.isVisible()) await lookup.click();
    else await page.getByText("Switch account", { exact: true }).click();
  }
  await input.fill(pubkey);
  await page.getByRole("button", { name: "Inspect account", exact: true }).click();
}

test.use({ video: process.env.RELAY_MANAGER_ARTIFACTS ? "on" : "off" });

test.beforeEach(async ({ page, browserName, baseURL, request }) => {
  if (process.env.PLAYWRIGHT_RELAY_MOBILE === "1" && !process.env.RELAY_MANAGER_REAL_FIXTURES) {
    const mock = process.env.PLAYWRIGHT_API_BASE_URL ?? "http://127.0.0.1:8080";
    const origin = new URL(mock);
    if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1") {
      throw new Error("The mobile signer fixtures require a loopback mock API.");
    }
    const response = await request.post(new URL("/__fixtures/relay-manager/reset", origin).href);
    expect(response.ok()).toBe(true);
  }
  if (browserName !== "webkit" || !baseURL) return;
  const origin = new URL(baseURL);
  if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1") return;
  await page.route(
    (url) => url.origin === origin.origin,
    async (route) => {
      if (!route.request().isNavigationRequest()) return route.continue();
      const response = await route.fetch();
      const headers = response.headers();
      // The test server speaks plain HTTP. WebKit also upgrades loopback asset URLs.
      const policy = headers["content-security-policy"];
      if (policy) {
        headers["content-security-policy"] = policy
          .split(";")
          .filter((directive) => directive.trim() !== "upgrade-insecure-requests")
          .join(";");
      }
      await route.fulfill({ response, headers });
    }
  );
});

test("keeps signed list inspection and an unsigned draft available during an index outage", async ({
  page,
}) => {
  const pubkey = fixtureAccounts["index-outage"];
  const source = fixtureSource(pubkey)!;
  await controlledRelays(page, [source]);
  let outage = true;
  await page.route("**/api/relay-manager/config?*", (route) =>
    outage
      ? route.fulfill({ status: 503, json: { error: { code: "overloaded" } } })
      : route.continue()
  );
  await page.goto(`/relays/manager?viewer=${pubkey}`);
  await expect(page.getByText(/The relay index is unavailable/)).toBeVisible();
  await page.getByRole("button", { name: "Edit relay draft" }).click();
  await page.getByRole("textbox", { name: "Relay address" }).fill(customOutbox);
  await page.getByRole("button", { name: "Add relay" }).click();
  await expect(page.getByRole("button", { name: "Validate draft" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Apply configuration" })).toHaveCount(0);
  await page.getByRole("button", { name: "Check signed public lists" }).click();
  await expect(
    page.getByText(
      "Showing signed lists found directly on relays. The NostrMash index may still show an older copy."
    )
  ).toBeVisible();
  outage = false;
  await page.getByRole("button", { name: "Retry configuration" }).click();
  const pending = page.waitForRequest(
    (request) => new URL(request.url()).pathname === "/api/relay-manager/optimize"
  );
  await page.getByRole("button", { name: "Validate draft" }).click();
  expect((await pending).postDataJSON().desired_relays.public_outbox).toEqual(
    expect.arrayContaining([customOutbox, sharedOutbox])
  );
  await expect(page.getByRole("heading", { name: "Review changes" })).toBeVisible();
});

test("mobile signer flow connects over NIP-46 and signs only a reviewed configuration", async ({
  page,
}) => {
  const pubkey = fixtureAccounts["remote-signer"];
  const source = fixtureSource(pubkey)!;
  const relay = "wss://remote-signer.example";
  const key = generateSecretKey();
  const signerKey = getPublicKey(key);
  const signed: UnsignedEvent[] = [];
  let rejectNextSignature = true;
  const relays = await controlledRelays(page, [source]);
  await page.routeWebSocket(/^wss:\/\/remote-signer\.example\/?$/, (socket) => {
    let subscription: string;
    socket.onMessage((data) => {
      const [type, message] = JSON.parse(String(data)) as [string, SignedEvent | string];
      if (type === "REQ" && typeof message === "string") {
        subscription = message;
        socket.send(JSON.stringify(["EOSE", subscription]));
      } else if (type === "EVENT" && typeof message !== "string") {
        const sharedKey = getConversationKey(key, message.pubkey);
        const { id, method, params } = JSON.parse(decrypt(message.content, sharedKey));
        let result: string | undefined = "ack";
        let error: string | undefined;
        if (method === "get_public_key") result = pubkey;
        if (method === "sign_event") {
          const draft: UnsignedEvent = JSON.parse(params[0]);
          if (rejectNextSignature) {
            rejectNextSignature = false;
            error = "The fixture user rejected signing";
            result = undefined;
          } else {
            signed.push(draft);
            result = JSON.stringify(signFixture(draft));
          }
        }
        const reply = finalizeEvent(
          {
            kind: 24133,
            created_at: Math.floor(Date.now() / 1000),
            tags: [["p", message.pubkey]],
            content: encrypt(JSON.stringify({ id, result, error }), sharedKey),
          },
          key
        );
        socket.send(JSON.stringify(["OK", message.id, true, ""]));
        socket.send(JSON.stringify(["EVENT", subscription, reply]));
      }
    });
  });
  await page.goto(`/relays/manager?viewer=${pubkey}`);
  await page.locator("summary").filter({ hasText: "Use a mobile or remote signer" }).press("Enter");
  await page
    .getByLabel("Remote signer link")
    .fill(`bunker://${signerKey}?relay=${encodeURIComponent(relay)}&secret=fixture-secret`);
  await page.getByRole("button", { name: "Connect remote signer" }).click();
  await expect(page.getByText("Connected", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Optimize my relays" }).click();
  await expect(page.getByRole("heading", { name: "Review changes" })).toBeFocused();
  expect(signed).toHaveLength(0);
  await page.getByRole("button", { name: "Apply configuration", exact: true }).click();
  await expect(page.getByText("The signer declined the signature request.")).toBeVisible();
  expect(signed).toHaveLength(0);
  expect(relays.sent).toHaveLength(0);
  await page.getByRole("button", { name: "Apply configuration", exact: true }).click();
  await expect(page.getByText("Sample verified", { exact: true })).toBeVisible();
  expect(signed.map(({ kind, pubkey }) => ({ kind, pubkey }))).toEqual([{ kind: 10002, pubkey }]);
  expect(relays.accepted.length).toBeGreaterThanOrEqual(2);
  await expect(page.getByRole("button", { name: "Back to my relays" })).toBeInViewport();
  const report = await new AxeBuilder({ page })
    .include("#main-content")
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(report.violations).toEqual([]);
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain("fixture-secret");
  await page.getByRole("button", { name: "Disconnect signer" }).click();
  await expect(page.getByText("Read-only", { exact: true })).toBeVisible();
});

test.describe("Relay Manager", () => {
  test("reviews, signs, publishes and verifies a replacement with a partial retry", async ({
    page,
    request,
  }, info) => {
    await request.post("http://127.0.0.1:8080/__fixtures/relay-manager/reset");
    const signed = await connectFixtureSigner(page);
    const sends: { url: string; event: SignedEvent }[] = [];
    let latest: SignedEvent = sourceEvent;
    const attempts = new Map<string, number>();
    await page.routeWebSocket(/^wss:\/\/(purplepag\.es|relay\.damus\.io|nos\.lol)\/?$/, (relay) => {
      relay.onMessage((data) => {
        const [type, value, ...filters] = JSON.parse(String(data));
        if (type === "REQ") {
          if (filters.some((filter: object) => matchesFixtureFilter(latest, filter)))
            relay.send(JSON.stringify(["EVENT", value, latest]));
          relay.send(JSON.stringify(["EOSE", value]));
        }
        if (type === "EVENT") {
          const host = new URL(relay.url()).hostname;
          const used = (attempts.get(host) ?? 0) + 1;
          attempts.set(host, used);
          sends.push({ url: host, event: value });
          const accepted = host !== "nos.lol" || used > 1;
          if (accepted) latest = value;
          relay.send(
            JSON.stringify(["OK", value.id, accepted, accepted ? "" : "restricted: test access"])
          );
        }
      });
    });
    await page.goto("/relays");
    await page.getByRole("link", { name: "Relay Manager" }).click();
    await expect(page.getByRole("heading", { name: "Relay Manager" })).toBeVisible();
    await inspect(page, managerPubkey);
    await expect(page).toHaveURL(new RegExp(`viewer=${managerPubkey}`));
    await expect(page.getByRole("heading", { name: "Avery Relay" })).toBeVisible();
    await expect(
      page.getByText("This role has few alternatives if a relay becomes unavailable.")
    ).toBeVisible();
    const roles = page.getByText("Choose a goal or add optional roles", { exact: true });
    await roles.click();
    await page.getByRole("checkbox", { name: "Public outbox" }).uncheck();
    await roles.click();
    await page.getByRole("button", { name: "Preview recommendations" }).click();
    await expect(page.getByRole("heading", { name: "Review changes" })).toBeVisible();
    await expect(page.getByText("Add", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("Remove", { exact: true }).first()).toBeVisible();
    expect(signed).toHaveLength(0);
    await page.getByRole("button", { name: "Connect my Nostr account" }).click();
    await expect(page.getByText("Connected", { exact: true })).toBeVisible();
    expect(signed).toHaveLength(0);
    if (process.env.RELAY_MANAGER_ARTIFACTS) {
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
      await page.screenshot({
        path: info.outputPath("relay-manager-desktop.png"),
        fullPage: true,
        animations: "disabled",
      });
    }
    await page.getByRole("button", { name: "Apply configuration" }).click();
    await expect(page.getByText("Sample verified", { exact: true })).toBeVisible();
    expect(signed).toHaveLength(1);
    expect(signed[0]?.content).toBe("preserved content");
    expect(signed[0]?.tags).toEqual([
      ["r", sharedOutbox, "write"],
      ["custom", "keep"],
      ["r", nextRelay, "read"],
    ]);
    expect(sends).toHaveLength(3);
    await expect(page.getByText("2 of 3 relays accepted")).toBeVisible();
    await expect(page.getByText(/index update pending/i)).toBeVisible();
    await page.getByRole("button", { name: "Refresh configuration" }).click();
    await expect(page.getByText("NostrMash index updated")).toBeVisible();
    await page.getByRole("button", { name: "Retry unaccepted relays" }).click();
    await expect(page.getByText("3 of 3 relays accepted")).toBeVisible();
    expect(signed).toHaveLength(1);
    expect(sends).toHaveLength(4);
    expect(new Set(sends.map(({ event }) => event.id)).size).toBe(1);
    await page.getByRole("button", { name: "Back to my relays" }).click();
    const current = page.getByRole("region", { name: "Your relays" });
    await expect(current.getByText(nextRelay, { exact: true }).first()).toBeVisible();
    await page.getByText("Publication history", { exact: true }).click();
    await expect(page.getByRole("button", { name: "Recheck event" })).toBeVisible();
    await page.reload();
    await page.getByText("Publication history", { exact: true }).click();
    await page.getByRole("button", { name: "Recheck event" }).click();
    await expect(page.getByText("The published event was verified in the sample.")).toBeVisible();
    expect(sends).toHaveLength(4);
    await page.getByText("Saved relay outcomes", { exact: true }).click();
    await expect(page.getByText(/Exact event found · Latest version agrees/).first()).toBeVisible();
    await page.getByText("Previous relay list", { exact: true }).click();
    await page.getByRole("button", { name: "Review previous relay list" }).click();
    await expect(page.getByRole("heading", { name: "Edit your relays" })).toBeFocused();
    await expect(page.getByRole("checkbox", { name: `Inbox for ${currentRelay}` })).toBeVisible();
    expect(signed).toHaveLength(1);
    expect(sends).toHaveLength(4);
    await page.getByRole("button", { name: "Clear publication history" }).click();
    await expect(page.getByText("Publication history", { exact: true })).toHaveCount(0);
  });

  test("keeps other accounts read-only and cannot apply an unreadable proposal on mobile", async ({
    page,
  }, info) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const signed = await connectFixtureSigner(page);
    await page.goto("/relays/manager");
    await page.getByText("Inspect a public account", { exact: true }).click();
    await page.getByRole("textbox", { name: "Inspect an account" }).fill("not-a-public-key");
    await page.getByRole("button", { name: "Inspect account", exact: true }).click();
    await expect(
      page.getByText("Enter a valid npub, nprofile or 64-character public key.")
    ).toBeVisible();
    await inspect(page, `nostr:${readOnlyPubkey}`);
    await expect(page.getByRole("heading", { name: "Public Observer" })).toBeVisible();
    await expect(page.getByText("Read-only", { exact: true })).toBeVisible();
    await page.getByText("Choose a goal or add optional roles", { exact: true }).click();
    await page.getByLabel("Relay goal").selectOption("privacy");
    await expect(page.getByText(/DM privacy depends on verified relay behavior/)).toBeVisible();
    await page.getByRole("button", { name: "Preview recommendations" }).click();
    await expect(
      page.getByText("We need a current relay list before these changes can be applied.")
    ).toBeVisible();
    await page.getByRole("button", { name: "Connect my Nostr account" }).click();
    await expect(page.getByText(/Your signer controls a different account/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Apply configuration" })).toHaveCount(0);
    const horizontalOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth
    );
    expect(horizontalOverflow).toBe(false);
    const violations = await new AxeBuilder({ page })
      .include("#main-content")
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .analyze();
    expect(violations.violations).toEqual([]);
    if (process.env.RELAY_MANAGER_ARTIFACTS) {
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
      await page.screenshot({
        path: info.outputPath("relay-manager-mobile.png"),
        fullPage: true,
        animations: "disabled",
      });
    }
    await inspect(page, "d".repeat(64));
    await expect(page.getByText(/Your signer controls a different account/)).toBeVisible();
    await expect(page.getByRole("heading", { name: "Review changes" })).toHaveCount(0);
    expect(signed).toHaveLength(0);
  });

  test("discards approval when a newer source appears during review", async ({ page }) => {
    const signed = await connectFixtureSigner(page);
    let latest = sourceEvent;
    await page.routeWebSocket(/^wss:\/\/(purplepag\.es|relay\.damus\.io|nos\.lol)\/?$/, (relay) => {
      relay.onMessage((data) => {
        const [type, id, ...filters] = JSON.parse(String(data));
        expect(type).toBe("REQ");
        if (filters.some((filter: object) => matchesFixtureFilter(latest, filter)))
          relay.send(JSON.stringify(["EVENT", id, latest]));
        relay.send(JSON.stringify(["EOSE", id]));
      });
    });
    await page.route("**/api/relay-manager/config?*", async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      data.sources[0].canonical_event_id = sourceEvent.id;
      data.sources[0].canonical_created_at = sourceEvent.created_at;
      data.sources[0].projection_event_id = sourceEvent.id;
      await route.fulfill({ response, json: data });
    });
    await page.route("**/api/relay-manager/optimize", async (route) => {
      const body = route.request().postDataJSON();
      const response = await route.fetch({
        postData: { ...body, source_events: body.source_events ?? [sourceEvent] },
      });
      await route.fulfill({ response });
    });
    await page.goto(`/relays/manager?viewer=${managerPubkey}`);
    await page.getByRole("button", { name: "Connect my Nostr account" }).click();
    await page.getByRole("button", { name: "Optimize my relays" }).click();
    await expect(page.getByRole("heading", { name: "Review changes" })).toBeVisible();
    latest = signFixture({
      ...sourceEvent,
      created_at: sourceEvent.created_at + 20,
      tags: [...sourceEvent.tags, ["updated", currentRelay]],
    });
    await page.getByRole("button", { name: "Apply configuration" }).click();
    await expect(page.getByText("The relay check changed your review")).toBeVisible();
    expect(signed).toHaveLength(0);
  });
});

async function controlledRelays(
  page: Page,
  initial: SignedEvent[],
  options: { authenticated?: boolean; rejectKind?: number; rejectDestination?: string } = {}
) {
  const versions = new Map(initial.map((event) => [event.kind, event]));
  const retained = initial.filter((event) => versions.get(event.kind)?.id !== event.id);
  const accepted: { url: string; event: SignedEvent }[] = [];
  const sent: { url: string; event: SignedEvent }[] = [];
  const auth: SignedEvent[] = [];
  let connections = 0;
  await page.routeWebSocket(/^wss:\/\//, (relay) => {
    const url = relay.url().replace(/\/$/, "");
    const challenge = `controlled-${++connections}`;
    const gated = Boolean(options.authenticated);
    let loggedIn = !gated;
    const frame = (...args: unknown[]) => relay.send(JSON.stringify(args));
    relay.onMessage((data) => {
      const [type, message, ...filters] = JSON.parse(String(data)) as [
        string,
        SignedEvent | string,
        ...{ kinds?: number[]; ids?: string[] }[],
      ];
      if (type === "AUTH" && typeof message !== "string") {
        auth.push(message);
        loggedIn =
          message.kind === 22242 &&
          message.content === "" &&
          JSON.stringify(message.tags) ===
            JSON.stringify([
              ["relay", url],
              ["challenge", challenge],
            ]);
        frame("OK", message.id, loggedIn, loggedIn ? "" : "invalid: incorrect authentication");
      } else if (type === "REQ" && typeof message === "string") {
        if (!loggedIn) {
          frame("AUTH", challenge);
          frame("CLOSED", message, "auth-required: authenticate this connection");
        } else {
          for (const event of [...versions.values(), ...retained]) {
            if (filters.some((filter) => matchesFixtureFilter(event, filter))) {
              frame("EVENT", message, event);
            }
          }
          frame("EOSE", message);
        }
      } else if (type === "EVENT" && typeof message !== "string") {
        if (!loggedIn) {
          frame("AUTH", challenge);
          frame("OK", message.id, false, "auth-required: authenticate this connection");
        } else {
          sent.push({ url, event: message });
          if (message.kind === options.rejectKind || url === options.rejectDestination) {
            frame("OK", message.id, false, "restricted: controlled relay denied publication");
            return;
          }
          versions.set(message.kind, message);
          accepted.push({ url, event: message });
          frame("OK", message.id, true, "");
        }
      }
    });
  });
  return { versions, sent, accepted, auth };
}

async function setupReview(page: Page, action: string) {
  await page.getByRole("button", { name: action, exact: true }).click();
  await expect(page.getByRole("heading", { name: "Review changes" })).toBeVisible();
}

async function authorizeCreation(page: Page) {
  await page.getByRole("button", { name: "Apply configuration", exact: true }).click();
  const confirm = page.getByRole("button", { name: "Authorize and apply configuration" });
  await expect(confirm).toBeDisabled();
  await page.getByRole("checkbox", { name: /I authorize creating or restoring/ }).check();
  await confirm.click();
}

test("upgrades legacy read/write memberships without signing or publishing the follows event", async ({
  page,
}, info) => {
  const pubkey = fixtureAccounts.legacy;
  const legacy = fixtureLegacy(pubkey);
  const signed = await connectFixtureSigner(page, { signerPubkey: pubkey });
  const relays = await controlledRelays(page, [legacy]);
  await page.goto(`/relays/manager?viewer=${pubkey}`);
  await expect(
    page.getByText(
      "Your account uses an older relay-list format. Upgrading helps modern Nostr apps find your posts and send you public events. Your existing follows will remain unchanged."
    )
  ).toBeVisible();
  const current = page.getByRole("region", { name: "Your relays" });
  await expect(current.getByRole("table", { name: "Relay memberships" })).toBeVisible();
  if (process.env.RELAY_MANAGER_ARTIFACTS) {
    await page.screenshot({
      path: info.outputPath("legacy-current-desktop.png"),
      animations: "disabled",
    });
  }
  await page.getByRole("button", { name: "Connect my Nostr account" }).click();
  await setupReview(page, "Upgrade my relays");
  await authorizeCreation(page);
  await expect(page.getByText("Sample verified", { exact: true })).toBeVisible();
  expect(signed.map(({ kind }) => kind)).toEqual([10002]);
  expect(relays.sent.length).toBeGreaterThan(0);
  expect(new Set(relays.sent.map(({ event }) => event.kind))).toEqual(new Set([10002]));
  expect(relays.versions.get(3)).toEqual(legacy);
  expect(relays.versions.get(3)?.tags).toEqual(legacy.tags);
  if (process.env.RELAY_MANAGER_ARTIFACTS) {
    await page.screenshot({
      path: info.outputPath("legacy-published-desktop.png"),
      fullPage: true,
      animations: "disabled",
    });
  }
});

test("creates a first modern list on mobile through an explicitly authorized relay sample", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const pubkey = fixtureAccounts.first;
  const signed = await connectFixtureSigner(page, { signerPubkey: pubkey });
  const relays = await controlledRelays(page, []);
  await page.goto("/relays/manager");
  const started = Date.now();
  await page.getByRole("button", { name: "Connect my Nostr account" }).click();
  await expect(page.getByText(/We couldn’t find a published relay list/)).toBeVisible();
  await setupReview(page, "Set up my relays");
  if (process.env.RELAY_MANAGER_ARTIFACTS) {
    await page.screenshot({
      path: info.outputPath("first-list-review-mobile.png"),
      fullPage: true,
      animations: "disabled",
    });
  }
  await authorizeCreation(page);
  await expect(page.getByText("Your relay configuration has been published.")).toBeVisible();
  expect(signed.map(({ kind }) => kind)).toEqual([10002]);
  expect(relays.versions.get(10002)?.tags).toEqual([
    ["r", nextRelay, "read"],
    ["r", sharedOutbox, "write"],
  ]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  if (process.env.RELAY_MANAGER_ARTIFACTS) {
    await info.attach("first-time-timing", {
      body: JSON.stringify({ milliseconds: Date.now() - started, inAppActions: 5 }),
      contentType: "application/json",
    });
    await page.screenshot({
      path: info.outputPath("first-list-published-mobile.png"),
      fullPage: true,
      animations: "disabled",
    });
  }
});

test("publishes the exact manual outbox draft to the new endpoint after scoped NIP-42 authentication", async ({
  page,
}, info) => {
  const pubkey = fixtureAccounts.manual;
  const signed = await connectFixtureSigner(page, { signerPubkey: pubkey });
  const relays = await controlledRelays(page, [fixtureSource(pubkey)!], { authenticated: true });
  await page.goto(`/relays/manager?viewer=${pubkey}`);
  await page.getByRole("button", { name: "Connect my Nostr account" }).click();
  const started = Date.now();
  await page.getByRole("button", { name: "Edit manually" }).click();
  await page.getByRole("textbox", { name: "Relay address" }).fill(customOutbox);
  await page.getByRole("button", { name: "Add relay" }).click();
  const outboxMembership = page.getByRole("checkbox", { name: `Outbox for ${sharedOutbox}` });
  await outboxMembership.click();
  await expect(outboxMembership).toHaveCount(0);
  await page.getByRole("button", { name: "Undo change" }).click();
  await expect(outboxMembership).toBeChecked();
  await outboxMembership.click();
  await page.getByRole("button", { name: "Validate draft" }).click();
  await page.getByText("Relays used to check and publish", { exact: true }).click();
  await page.getByRole("checkbox", { name: /Allow my signer to authenticate/ }).check();
  await expect(page.getByText(customOutbox, { exact: true }).first()).toBeVisible();
  if (process.env.RELAY_MANAGER_ARTIFACTS) {
    await page.screenshot({
      path: info.outputPath("manual-review-desktop.png"),
      fullPage: true,
      animations: "disabled",
    });
  }
  await page.getByRole("button", { name: "Apply configuration", exact: true }).click();
  await expect(page.getByText("Your relay configuration has been published.")).toBeVisible();
  if (process.env.RELAY_MANAGER_ARTIFACTS) {
    await info.attach("manual-edit-timing", {
      body: JSON.stringify({
        milliseconds: Date.now() - started,
        inAppActions: 9,
        includesUndoAndScopedAuthentication: true,
      }),
      contentType: "application/json",
    });
    await page.screenshot({
      path: info.outputPath("manual-published-desktop.png"),
      animations: "disabled",
    });
  }
  expect(relays.auth.length).toBeGreaterThan(0);
  expect(new Set(relays.auth.map(({ kind }) => kind))).toEqual(new Set([22242]));
  expect(signed.filter(({ kind }) => kind !== 22242)).toHaveLength(1);
  expect(relays.sent.find(({ url }) => url === customOutbox)?.event.tags).toEqual([
    ["custom", "keep"],
    ["r", currentRelay, "read"],
    ["r", customOutbox, "write"],
  ]);
});

test("reconciles an indexed absence with signed public, DM and KeyPackage lists", async ({
  page,
}) => {
  const pubkey = fixtureAccounts["source-missing"];
  const publicList = signFixture({ ...sourceEvent, pubkey });
  const relayList = (kind: number) =>
    signFixture({
      pubkey,
      kind,
      created_at: publicList.created_at,
      tags: [["relay", nextRelay]],
      content: "",
    });
  const relays = await controlledRelays(page, [publicList, relayList(10050), relayList(10051)]);
  await page.goto(`/relays/manager?viewer=${pubkey}`);
  await expect(page.getByText("Public list undiscovered", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Check signed public lists" }).click();
  await expect(page.getByText(/Apps use your public relay list/)).toBeVisible();
  await expect(
    page.getByText(
      "Showing signed lists found directly on relays. The NostrMash index may still show an older copy.",
      { exact: true }
    )
  ).toBeVisible();
  const current = page.getByRole("region", { name: "Your relays" });
  await expect(current.getByRole("row").filter({ hasText: currentRelay })).toBeVisible();
  await expect(current.getByRole("row").filter({ hasText: nextRelay })).toBeVisible();
  await page.getByText("Advanced lists and evidence", { exact: true }).click();
  const keypackage = page.locator("summary").filter({ hasText: "KeyPackage transport" });
  await keypackage.click();
  await expect(
    keypackage.locator("xpath=ancestor::details[1]").getByText(nextRelay, { exact: true })
  ).toBeVisible();
  expect(relays.sent).toHaveLength(0);
});

test("recovers partial receipts and sends the same event to an explicitly chosen outbox relay", async ({
  page,
}) => {
  const pubkey = fixtureAccounts["extra-target"];
  const signed = await connectFixtureSigner(page, { signerPubkey: pubkey });
  const added = [
    "wss://a.example.com/relay",
    "wss://b.example.com/relay",
    "wss://c.example.com/relay",
  ];
  const relays = await controlledRelays(page, [fixtureSource(pubkey)!], {
    rejectDestination: currentRelay,
  });
  await page.route("**/api/relay-manager/verify", async (route) => {
    const { event, relays: targets } = route.request().postDataJSON() as {
      event: SignedEvent;
      relays: string[];
    };
    await route.fulfill({
      json: {
        signature_valid: true,
        event_id: event.id,
        note: "Controlled incomplete latest-version sample.",
        retrieved_count: 0,
        exact_retrieved_count: 0,
        latest_agreement_count: 0,
        latest_agreement: false,
        partial: false,
        sample_verified: false,
        sample_agreement: false,
        relays: targets.map((relay_url, index) => ({
          relay_url,
          outcome: index ? "not_found" : "closed",
          retrieved: false,
          latest_verified: false,
          latest_agrees: false,
        })),
      },
    });
  });
  await page.goto(`/relays/manager?viewer=${pubkey}`);
  await page.getByRole("button", { name: "Connect my Nostr account" }).click();
  await page.getByRole("button", { name: "Edit manually" }).click();
  await page.getByLabel("Add to").selectOption("public_outbox");
  for (const url of added) {
    await page.getByRole("textbox", { name: "Relay address" }).fill(url);
    await page.getByRole("button", { name: "Add relay" }).click();
  }
  await page.getByRole("button", { name: "Validate draft" }).click();
  await page.getByRole("button", { name: "Apply configuration" }).click();
  await expect(page.getByText("Sample verification incomplete", { exact: true })).toBeVisible();
  await expect(page.getByText(/Exact event found · index update pending/)).toBeVisible();
  await page.getByText("Sampled relay checks", { exact: true }).click();
  await expect(page.getByText(/closed · Exact event found/)).toBeVisible();
  await page.getByText("Publication acknowledgements", { exact: true }).click();
  await expect(
    page.getByText("restricted: controlled relay denied publication", { exact: true })
  ).toBeVisible();
  const sent = relays.sent.length;
  const spare = added.find((url) => !relays.sent.some((item) => item.url === url))!;
  expect(spare).toBeTruthy();
  await page.getByText("Publish to another outbox relay", { exact: true }).click();
  await page.getByLabel("Additional publication relay").selectOption(spare);
  await page.getByRole("button", { name: "Publish signed event to selected relay" }).click();
  await expect.poll(() => relays.sent.length).toBe(sent + 1);
  await expect(page.getByText(/of 6 relays accepted/)).toBeVisible();
  expect(relays.sent.at(-1)?.url).toBe(spare);
  expect(new Set(relays.sent.map(({ event }) => event.id)).size).toBe(1);
  expect(signed).toHaveLength(1);

  const eventId = relays.sent[0]!.event.id;
  await page.reload();
  await page.getByText("Publication history", { exact: true }).click();
  await expect(page.getByText(eventId, { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Recheck event" }).click();
  await expect(
    page.getByText("The exact event was found. Latest-version agreement remains incomplete.")
  ).toBeVisible();
  expect(relays.sent).toHaveLength(sent + 1);
});

test("distinguishes an explicitly empty list and replaces the signed source", async ({ page }) => {
  const pubkey = fixtureAccounts.empty;
  const signed = await connectFixtureSigner(page, { signerPubkey: pubkey });
  await controlledRelays(page, [fixtureSource(pubkey)!]);
  await page.goto(`/relays/manager?viewer=${pubkey}`);
  await expect(page.getByText("Published list is empty", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Connect my Nostr account" }).click();
  await page.getByRole("button", { name: "Optimize my relays" }).click();
  await page.getByRole("button", { name: "Apply configuration", exact: true }).click();
  await expect(page.getByText("Sample verified", { exact: true })).toBeVisible();
  expect(signed[0]?.tags).toContainEqual(["custom", "keep"]);
});

test("revalidates only the selected eligible group before applying", async ({ page }) => {
  const pubkey = fixtureAccounts.partial;
  const signed = await connectFixtureSigner(page, { signerPubkey: pubkey });
  await controlledRelays(page, [fixtureSource(pubkey)!]);
  await page.goto(`/relays/manager?viewer=${pubkey}`);
  await page.getByRole("button", { name: "Connect my Nostr account" }).click();
  await page.getByText("Choose a goal or add optional roles", { exact: true }).click();
  await page.getByRole("checkbox", { name: /Search relays/ }).check();
  await page.getByRole("button", { name: "Optimize my relays" }).click();
  await expect(page.getByText("This list cannot advance in this scope.")).toBeVisible();
  await page.getByRole("button", { name: "Review eligible lists only" }).click();
  await expect(page.getByText("This list cannot advance in this scope.")).toHaveCount(0);
  await page.getByRole("button", { name: "Apply configuration", exact: true }).click();
  await expect(page.getByText("Sample verified", { exact: true })).toBeVisible();
  expect(signed.map(({ kind }) => kind)).toEqual([10002]);
});

test("requires explicit restoration consent for a signed coordinate tombstone", async ({
  page,
}) => {
  const pubkey = fixtureAccounts.deleted;
  const deletion = fixtureDeletion(pubkey);
  const signed = await connectFixtureSigner(page, { signerPubkey: pubkey });
  await controlledRelays(page, [deletion]);
  await page.goto(`/relays/manager?viewer=${pubkey}`);
  await page.getByRole("button", { name: "Connect my Nostr account" }).click();
  await setupReview(page, "Review restoration");
  await authorizeCreation(page);
  await expect(page.getByText("Sample verified", { exact: true })).toBeVisible();
  expect(signed[0]?.kind).toBe(10002);
  expect(signed[0]?.created_at).toBeGreaterThan(deletion.created_at);
});

test("requires a fresh replacement review when a modern source appears during legacy migration", async ({
  page,
}) => {
  const pubkey = fixtureAccounts.conflict;
  const signed = await connectFixtureSigner(page, { signerPubkey: pubkey });
  const legacy = fixtureLegacy(pubkey);
  const relays = await controlledRelays(page, [legacy]);
  await page.goto(`/relays/manager?viewer=${pubkey}`);
  await page.getByRole("button", { name: "Connect my Nostr account" }).click();
  await setupReview(page, "Upgrade my relays");
  await page.getByRole("button", { name: "Apply configuration", exact: true }).click();
  await page.getByRole("checkbox", { name: /I authorize creating or restoring/ }).check();
  relays.versions.set(
    10002,
    signFixture({ ...sourceEvent, pubkey, created_at: sourceEvent.created_at + 20 })
  );
  await page.getByRole("button", { name: "Authorize and apply configuration" }).click();
  await expect(page.getByText(/The relay check changed your review/)).toBeVisible();
  expect(signed).toHaveLength(0);
  expect(relays.sent).toHaveLength(0);
});

test("reports separate list outcomes and blocks retry after a newer configuration appears", async ({
  page,
}, info) => {
  const pubkey = fixtureAccounts["partial-send"];
  const signed = await connectFixtureSigner(page, { signerPubkey: pubkey });
  const relays = await controlledRelays(page, [fixtureSource(pubkey)!], { rejectKind: 10050 });
  await page.route("**/api/relay-manager/verify", async (route) => {
    const { event } = route.request().postDataJSON() as { event: SignedEvent };
    if (event.kind !== 10050) return route.continue();
    await route.fulfill({
      json: {
        signature_valid: true,
        event_id: event.id,
        note: "Controlled read-back",
        sample_verified: false,
        sample_agreement: false,
        exact_retrieved_count: 0,
        latest_agreement_count: 0,
        retrieved_count: 0,
        latest_agreement: false,
        partial: false,
        relays: [],
      },
    });
  });
  await page.goto(`/relays/manager?viewer=${pubkey}`);
  await page.getByRole("button", { name: "Connect my Nostr account" }).click();
  await page.getByText("Choose a goal or add optional roles", { exact: true }).click();
  await page.getByRole("checkbox", { name: /DM inbox/ }).check();
  await page.getByRole("button", { name: "Optimize my relays" }).click();
  await authorizeCreation(page);
  await expect(
    page.getByText("Partial publication. 1 of 2 lists were accepted or read back.")
  ).toBeVisible();
  await expect(page.getByText("Publication rejected", { exact: true })).toBeVisible();
  if (process.env.RELAY_MANAGER_ARTIFACTS)
    await page.screenshot({
      path: info.outputPath("partial-publication-desktop.png"),
      fullPage: true,
      animations: "disabled",
    });
  const rejected = signed.find(({ kind }) => kind === 10050)!;
  await page.clock.setFixedTime((rejected.created_at + 2) * 1000);
  relays.versions.set(
    10050,
    signFixture({
      ...rejected,
      created_at: rejected.created_at + 1,
      tags: [["relay", sharedOutbox]],
    })
  );
  const attempts = relays.sent.length;
  await page.getByRole("button", { name: "Retry unaccepted relays" }).click();
  await expect(page.getByText(/A newer or deleted configuration was detected/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry unaccepted relays" })).toHaveCount(0);
  expect(relays.sent).toHaveLength(attempts);
});

const signedInboxOnly = "wss://member.example.com/relay";

async function draftInbox(page: Page) {
  await page.getByRole("button", { name: "Edit manually" }).click();
  await page.getByRole("textbox", { name: "Relay address" }).fill(signedInboxOnly);
  await page.getByLabel("Add to").selectOption("public_inbox");
  await page.getByRole("button", { name: "Add relay" }).click();
  await page.getByRole("button", { name: "Validate draft" }).click();
}

function newBlocklist(pubkey: string, url: string, sign = signFixture): SignedEvent {
  return sign({
    pubkey,
    kind: 10006,
    content: "",
    created_at: Math.floor(Date.now() / 1000) - 1,
    tags: [["relay", url]],
  });
}

for (const mode of ["blocked-member", "blocked-destination"] as const) {
  test(`invalidates retry after a new blocklist changes the ${mode}`, async ({ page }) => {
    const pubkey = fixtureAccounts[mode];
    const member = mode === "blocked-member";
    const rejected = member ? nextRelay : currentRelay;
    const relays = await controlledRelays(page, [fixtureSource(pubkey)!], {
      rejectDestination: rejected,
    });
    const signed = await connectFixtureSigner(page, { signerPubkey: pubkey });
    await page.goto(`/relays/manager?viewer=${pubkey}`);
    await page.getByRole("button", { name: "Connect my Nostr account" }).click();
    if (member) await draftInbox(page);
    else {
      await page.getByRole("button", { name: "Optimize my relays" }).click();
    }
    await page.getByRole("button", { name: "Apply configuration", exact: true }).click();
    const retry = page.getByRole("button", { name: "Retry unaccepted relays" });
    await expect(retry).toBeEnabled();
    expect(relays.accepted.length).toBeGreaterThan(0);
    expect(relays.sent.length).toBeGreaterThan(relays.accepted.length);
    const previousSends = relays.sent.length;
    expect(signed[0]?.tags.some(([, url]) => url === (member ? signedInboxOnly : rejected))).toBe(
      member
    );
    if (member) expect(relays.sent.some(({ url }) => url === signedInboxOnly)).toBe(false);
    relays.versions.set(
      10006,
      newBlocklist(
        pubkey,
        member ? " WSS://MEMBER.EXAMPLE.COM:443/relay " : " WSS://PURPLEPAG.ES:443/ "
      )
    );
    await retry.click();
    await expect(
      page.getByRole("alert").filter({
        hasText: member
          ? "The signed list contains a relay"
          : "An approved publication destination",
      })
    ).toBeVisible();
    await expect(retry).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Review a fresh configuration" })).toBeVisible();
    expect(relays.sent).toHaveLength(previousSends);
    expect(signed).toHaveLength(1);
    await page.getByText("Publication history", { exact: true }).click();
    await expect(page.getByRole("button", { name: "Recheck event" })).toBeVisible();
  });
}

test("blocks the first network send when a list member becomes blocked while the signer is open", async ({
  page,
}) => {
  const pubkey = fixtureAccounts["blocked-after-sign"];
  const relays = await controlledRelays(page, [fixtureSource(pubkey)!]);
  await connectFixtureSigner(page, {
    signerPubkey: pubkey,
    afterSign: () => {
      relays.versions.set(10006, newBlocklist(pubkey, signedInboxOnly));
    },
  });
  await page.goto(`/relays/manager?viewer=${pubkey}`);
  await page.getByRole("button", { name: "Connect my Nostr account" }).click();
  await draftInbox(page);
  await page.getByRole("button", { name: "Apply configuration", exact: true }).click();
  await expect(
    page.getByRole("alert").filter({ hasText: "The signed list contains a relay" })
  ).toBeVisible();
  await expect(page.getByText("Signed · no transmission recorded", { exact: true })).toBeVisible();
  expect(relays.sent).toHaveLength(0);
});

test("reconnecting a signer cannot restore retry authorization", async ({ page }) => {
  const pubkey = fixtureAccounts["retry-disconnected"];
  const signed = await connectFixtureSigner(page, { signerPubkey: pubkey });
  const relays = await controlledRelays(page, [fixtureSource(pubkey)!], {
    rejectDestination: currentRelay,
  });
  await page.goto(`/relays/manager?viewer=${pubkey}`);
  await page.getByRole("button", { name: "Connect my Nostr account" }).click();
  await draftInbox(page);
  await page.getByRole("button", { name: "Apply configuration", exact: true }).click();
  const retry = page.getByRole("button", { name: "Retry unaccepted relays" });
  await expect(retry).toBeEnabled();
  const sentCount = relays.sent.length;
  await page.getByRole("button", { name: "Disconnect signer" }).click();
  await page.getByRole("button", { name: "Connect my Nostr account" }).click();
  await expect(page.getByText("Connected", { exact: true })).toBeVisible();
  await expect(retry).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Review a fresh configuration" })).toBeVisible();
  expect(signed).toHaveLength(1);
  expect(relays.sent).toHaveLength(sentCount);
});

for (const width of [1280, 390]) {
  test(`shows modern relays above unreadable historical data at ${width}px`, async ({
    page,
  }, info) => {
    const pubkey = fixtureAccounts["historical-unreadable"];
    await page.setViewportSize({ width, height: 900 });
    await page.route("**/api/relay-manager/config?*", async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      data.account.public_configuration = {
        modern: { state: "present" },
        legacy: { state: "unreadable" },
        effective_source: "modern",
        next_operation: "replacement",
        migration: "not_needed",
      };
      await route.fulfill({ response, json: data });
    });
    await page.goto(`/relays/manager?viewer=${pubkey}`);
    await expect(page.getByText(/Apps use your public relay list/)).toBeVisible();
    await expect(page.getByText("Historical relay data is unavailable.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Preview recommendations" })).toBeVisible();
    await expect(
      page
        .getByRole("region", { name: "Your relays" })
        .getByText(sharedOutbox, { exact: true })
        .first()
    ).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    if (process.env.RELAY_MANAGER_ARTIFACTS)
      await page.screenshot({
        path: info.outputPath(`historical-after-${width}.png`),
        fullPage: true,
        animations: "disabled",
      });
  });
}

for (const width of [1440, 390]) {
  test(`keeps an unchanged long review actionable through one apply at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 844 });
    const pubkey = fixtureAccounts[width === 390 ? "long-review-mobile" : "long-review-desktop"];
    const source = fixtureSource(pubkey)!;
    const relays = await controlledRelays(page, [source]);
    let approve!: () => void;
    const sign = new Promise<void>((resolve) => {
      approve = resolve;
    });
    const signed = await connectFixtureSigner(page, {
      signerPubkey: pubkey,
      afterSign: () => sign,
    });
    let finishVerification!: () => void;
    const verification = new Promise<void>((resolve) => {
      finishVerification = resolve;
    });
    let planRequests = 0;
    await page.route("**/api/relay-manager/optimize", async (route) => {
      const response = await route.fetch();
      const plan = await response.json();
      planRequests += 1;
      if (planRequests > 1) {
        plan.generated_at = "2026-07-30T10:20:00.000Z";
        plan.roles.reverse();
        for (const role of plan.roles) {
          role.selection.selected?.reverse();
          for (const reason of role.recommendations ?? []) {
            reason.attention_required = true;
            reason.text = "Updated measurement from the same relay sample.";
          }
        }
        for (const group of plan.proposal.event_groups ?? []) group.requested_roles.reverse();
      }
      plan.proposal.warnings = Array.from({ length: 14 }, (_, index) => ({
        code: `test-observation-${index}`,
        text: `Test observation ${index + 1} for this review.`,
      }));
      await route.fulfill({ response, json: plan });
    });
    await page.route("**/api/relay-manager/verify", async (route) => {
      await verification;
      await route.continue();
    });

    try {
      await page.goto("/relays/manager");
      const start = Date.now();
      await page.getByRole("button", { name: "Connect my Nostr account" }).click();
      await page.getByRole("button", { name: "Optimize my relays" }).click();
      await expect(page.getByRole("heading", { name: "Review changes" })).toBeFocused();
      const apply = page.getByRole("button", { name: "Apply configuration", exact: true });
      await page.getByText("Exact relay configuration", { exact: true }).click();
      await page.evaluate(() => window.scrollTo(0, 625));
      const reviewY = await page.evaluate(() => window.scrollY);
      expect(reviewY).toBeGreaterThan(400);
      await expect(apply).toBeInViewport();
      expect(
        await apply.evaluate((button) => {
          const { x, y, width, height } = button.getBoundingClientRect();
          return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
        })
      ).toBe(true);
      await apply.evaluate((button: HTMLButtonElement) => {
        button.click();
        button.click();
      });
      await expect(page.getByText("Waiting for your signer…")).toBeVisible();
      expect(await page.evaluate(() => window.scrollY)).toBe(reviewY);
      await expect(page.getByText("The relay check changed your review")).toHaveCount(0);
      expect(planRequests).toBe(2);
      expect(signed).toHaveLength(1);
      expect(relays.sent).toHaveLength(0);
      await expect(page.getByRole("heading", { name: "Publication outcome" })).toHaveCount(0);
      approve();
      await expect(
        page.getByText("Checking the published configuration…", { exact: true })
      ).toBeVisible();
      expect(relays.accepted.length).toBeGreaterThanOrEqual(2);
      expect(await page.evaluate(() => window.scrollY)).toBe(reviewY);
      await expect(page.getByText("Your relay configuration has been published.")).toHaveCount(0);
      finishVerification();
      await expect(page.getByText("Your relay configuration has been published.")).toBeVisible();
      await expect(page.getByText("Sample verified", { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Back to my relays" })).toBeInViewport();
      expect(signed).toHaveLength(1);
      if (process.env.RELAY_MANAGER_ARTIFACTS) {
        await info.attach("replacement-timing", {
          body: JSON.stringify({ width, milliseconds: Date.now() - start, inAppActions: 3 }),
          contentType: "application/json",
        });
        await page.screenshot({
          path: info.outputPath(`replacement-outcome-${width}.png`),
          animations: "disabled",
        });
      }
    } finally {
      approve();
      finishVerification();
    }
  });

  test(`consolidates nine dual-role relays and keeps empty diagnostics compact at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 844 });
    const endpoint = (index: number) => `wss://relay-${index + 1}.example.com`;
    await page.route("**/api/relay-manager/config?*", async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      for (const role of data.account.roles) {
        if (role.role.startsWith("public_")) {
          role.relays = Array.from({ length: 9 }, (_, index) => ({
            ...role.relays[0],
            url: endpoint(index),
          }));
        }
      }
      await route.fulfill({ response, json: data });
    });
    await page.route("**/api/relay-manager/diagnostics?*", async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      await route.fulfill({ response, json: { ...data, findings: [] } });
    });
    await page.goto(`/relays/manager?viewer=${managerPubkey}`);
    const table = page.getByRole("table", { name: "Relay memberships" });
    for (let index = 0; index < 9; index++) {
      const row = table.getByRole("row").filter({ hasText: endpoint(index) });
      await expect(row).toHaveCount(1);
      await expect(row.getByText("Inbox", { exact: true })).toBeAttached();
      await expect(row.getByText("Outbox", { exact: true })).toBeAttached();
    }
    const counts = page.getByRole("region", { name: "Your relays" }).locator("dl").first();
    for (const label of ["Unique relays", "Inbox", "Outbox"]) {
      await expect(
        counts
          .locator("div")
          .filter({ has: page.getByText(label, { exact: true }) })
          .locator("dd")
      ).toHaveText("9");
    }
    const diagnostics = page.getByRole("region", { name: "Configuration diagnostics" });
    await expect(diagnostics).toHaveText(
      "No configuration issues detected in the available evidence."
    );
    expect((await diagnostics.boundingBox())!.height).toBeLessThan(80);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    const report = await new AxeBuilder({ page })
      .include("#main-content")
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .analyze();
    expect(report.violations).toEqual([]);
    if (process.env.RELAY_MANAGER_ARTIFACTS) {
      await page.screenshot({
        path: info.outputPath(`unified-relays-${width}.png`),
        fullPage: true,
        animations: "disabled",
      });
    }
  });
}

test("expires owner consent and removes the review when switching accounts", async ({ page }) => {
  const pubkey = fixtureAccounts["switch-approval"];
  const signed = await connectFixtureSigner(page, { signerPubkey: pubkey });
  const relays = await controlledRelays(page, []);
  const initialTime = Date.now();
  await page.clock.setFixedTime(initialTime);
  await page.goto(`/relays/manager?viewer=${pubkey}`);
  await page.getByRole("button", { name: "Connect my Nostr account" }).click();
  await setupReview(page, "Set up my relays");
  await page.getByRole("button", { name: "Apply configuration", exact: true }).click();
  await page.getByRole("checkbox", { name: /I authorize creating or restoring/ }).check();
  await page.clock.setFixedTime(initialTime + 121_000);
  await page.getByRole("button", { name: "Authorize and apply configuration" }).click();
  await expect(page.getByText(/This review expired/)).toBeVisible();
  await page.getByRole("button", { name: "Apply configuration", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Authorize and apply configuration" })
  ).toBeDisabled();
  await inspect(page, readOnlyPubkey);
  await expect(page.getByRole("heading", { name: "Public Observer" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Authorize and apply configuration" })).toHaveCount(
    0
  );
  expect(signed).toHaveLength(0);
  expect(relays.sent).toHaveLength(0);
});

test("discards a signature that returns after the inspected account changes", async ({ page }) => {
  const pubkey = fixtureAccounts["switch-signing"];
  let finishSignature: () => void = () => undefined;
  const waiting = new Promise<void>((resolve) => {
    finishSignature = resolve;
  });
  const signed = await connectFixtureSigner(page, {
    signerPubkey: pubkey,
    afterSign: () => waiting,
  });
  const relays = await controlledRelays(page, [fixtureSource(pubkey)!]);
  await page.goto(`/relays/manager?viewer=${pubkey}`);
  await page.getByRole("button", { name: "Connect my Nostr account" }).click();
  await page.getByRole("button", { name: "Optimize my relays" }).click();
  await page.getByRole("button", { name: "Apply configuration", exact: true }).click();
  await expect.poll(() => signed.length).toBe(1);
  await inspect(page, readOnlyPubkey);
  await expect(page.getByRole("heading", { name: "Public Observer" })).toBeVisible();
  finishSignature();
  await expect(page.getByRole("heading", { name: "Publication outcome" })).toHaveCount(0);
  expect(relays.sent).toHaveLength(0);
});

test("aborts pending relay publication when the inspected account changes", async ({ page }) => {
  const pubkey = fixtureAccounts["switch-publish"];
  await connectFixtureSigner(page, { signerPubkey: pubkey });
  const base = fixtureSource(pubkey)!;
  let sends = 0;
  let verified = 0;
  await page.routeWebSocket(/^wss:\/\//, (relay) => {
    relay.onMessage((data) => {
      const [type, message, ...filters] = JSON.parse(String(data));
      if (type === "REQ") {
        if (filters.some((filter: object) => matchesFixtureFilter(base, filter)))
          relay.send(JSON.stringify(["EVENT", message, base]));
        relay.send(JSON.stringify(["EOSE", message]));
      }
      if (type === "EVENT") sends++;
    });
  });
  await page.route("**/api/relay-manager/verify", (route) => {
    verified++;
    return route.abort();
  });
  await page.goto(`/relays/manager?viewer=${pubkey}`);
  await page.getByRole("button", { name: "Connect my Nostr account" }).click();
  await page.getByRole("button", { name: "Optimize my relays" }).click();
  await page.getByRole("button", { name: "Apply configuration", exact: true }).click();
  await expect.poll(() => sends).toBeGreaterThan(0);
  await inspect(page, readOnlyPubkey);
  await expect(page.getByRole("heading", { name: "Public Observer" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Publication outcome" })).toHaveCount(0);
  expect(verified).toBe(0);
});

type IntegrationFixture = {
  pubkey: string;
  events: SignedEvent[];
  synthetic_test_key: string;
  newer_event?: SignedEvent;
};

function integrationSigner(fixture: IntegrationFixture) {
  expect(Buffer.from(schnorr.getPublicKey(fixture.synthetic_test_key)).toString("hex")).toBe(
    fixture.pubkey
  );
  return (event: UnsignedEvent): SignedEvent => {
    expect(event.pubkey).toBe(fixture.pubkey);
    const digest = createHash("sha256")
      .update(
        JSON.stringify([0, event.pubkey, event.created_at, event.kind, event.tags, event.content])
      )
      .digest();
    return {
      ...event,
      id: digest.toString("hex"),
      sig: Buffer.from(schnorr.sign(digest, fixture.synthetic_test_key)).toString("hex"),
    };
  };
}

test.describe("Go API integration", () => {
  const fixturesPath = process.env.RELAY_MANAGER_REAL_FIXTURES;
  test.skip(
    !fixturesPath,
    "Run the pinned backend integration launcher to provide the isolated API and signed fixtures."
  );

  test.beforeAll(() => {
    const pinned = readFileSync("e2e/relay-manager-backend-ref.txt", "utf8").trim();
    expect(pinned).toMatch(/^[a-f0-9]{40}$/);
    expect(process.env.RELAY_MANAGER_BACKEND_COMMIT).toBe(pinned);
    expect(process.env.PLAYWRIGHT_API_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(process.env.RELAY_MANAGER_REAL_VERIFIER).toBe(process.env.PLAYWRIGHT_API_BASE_URL);
  });

  for (const [mode, action] of [
    ["legacy", "Upgrade my relays"],
    ["missing", "Set up my relays"],
    ["recreation", "Review restoration"],
    ["replacement", "Edit manually"],
    ["empty", "Optimize my relays"],
    ["deleted-blocklist", "Optimize my relays"],
    ["independent", "Optimize my relays"],
    ["surviving", "Optimize my relays"],
    ["exclusion", "Optimize my relays"],
    ["conflict", "Optimize my relays"],
    ["blocked-retry", "Edit manually"],
  ] as const) {
    test(`checks ${mode} against the Go optimizer and controlled relays`, async ({
      page,
    }, info) => {
      // The Go API refills the 30/minute personalized bucket shared by all
      // test browsers. Leave room for setup, source checks, and verification.
      test.setTimeout(45_000);
      if (mode !== "legacy") await new Promise((resolve) => setTimeout(resolve, 16_000));
      const fixture = JSON.parse(readFileSync(fixturesPath!, "utf8"))[
        mode === "blocked-retry" || mode === "exclusion" ? "replacement" : mode
      ] as IntegrationFixture;
      expect(fixture).toBeDefined();
      const sign = integrationSigner(fixture);
      const contacts =
        mode === "surviving"
          ? sign({
              pubkey: fixture.pubkey,
              kind: 3,
              created_at: Math.floor(Date.now() / 1000) - 60,
              content: "",
              tags: [["p", readOnlyPubkey]],
            })
          : undefined;
      if (mode === "missing") await page.setViewportSize({ width: 390, height: 844 });
      const signed = await connectFixtureSigner(page, { signerPubkey: fixture.pubkey, sign });
      const relays = await controlledRelays(
        page,
        contacts ? [...fixture.events, contacts] : fixture.events,
        {
          rejectDestination: mode === "blocked-retry" ? nextRelay : undefined,
        }
      );
      const readback = await readbackRelays(relays.accepted);
      const verifyResponses: number[] = [];
      const optimizerRequests: { desired_relays?: Record<string, string[]> }[] = [];
      page.on("request", (request) => {
        if (new URL(request.url()).pathname === "/api/relay-manager/optimize")
          optimizerRequests.push(request.postDataJSON());
      });
      page.on("response", (response) => {
        if (new URL(response.url()).pathname === "/api/relay-manager/verify")
          verifyResponses.push(response.status());
      });
      try {
        await page.route("**/api/relay-manager/verify", async (route) => {
          // The browser publishes to controlled virtual WSS servers. The Go
          // verifier sees their accepted events on two local read-back replicas.
          // Preserve the actual frontend URL, request adapter and response.
          const { event, relays } = route.request().postDataJSON() as {
            event: SignedEvent;
            relays: string[];
          };
          await route.continue({
            postData: JSON.stringify({ event, relays: readback.targetsFor(event, relays) }),
          });
        });
        await page.goto(`/relays/manager?viewer=${fixture.pubkey}`);
        await page.getByRole("button", { name: "Connect my Nostr account" }).click();
        if (mode === "surviving") {
          await expect(
            page.getByText(
              "Showing signed lists found directly on relays. The NostrMash index may still show an older copy.",
              { exact: true }
            )
          ).toBeVisible();
          await expect(page.getByText(/Apps use your public relay list/)).toBeVisible();
        }

        if (mode === "blocked-retry") {
          await draftInbox(page);
        } else {
          if (mode === "replacement") {
            await page.getByRole("button", { name: action, exact: true }).click();
            await page.getByRole("textbox", { name: "Relay address" }).fill(customOutbox);
            await page.getByRole("button", { name: "Add relay" }).click();
            const outbox = fixture.events
              .find(({ kind }) => kind === 10002)
              ?.tags.find(([name, , marker]) => name === "r" && marker === "write")?.[1];
            if (outbox)
              await page.getByRole("button", { name: `Remove ${new URL(outbox).host}` }).click();
            await page.getByRole("button", { name: "Validate draft" }).click();
          } else {
            if (mode === "exclusion") {
              await page.getByText("Choose a goal or add optional roles", { exact: true }).click();
              await page.getByRole("checkbox", { name: "Public outbox" }).uncheck();
              await page.getByText("Advanced constraints", { exact: true }).click();
              await page.getByLabel("Excluded relays").fill("wss://in.example");
              await page.getByLabel("Retain eligible existing relays").selectOption("yes");
            }
            if (mode === "independent") {
              await page.getByText("Choose a goal or add optional roles", { exact: true }).click();
              await page.getByRole("checkbox", { name: /Search relays/ }).check();
            }
            const optimizerResponse = contacts
              ? page.waitForResponse(
                  (response) => new URL(response.url()).pathname === "/api/relay-manager/optimize"
                )
              : undefined;
            await page.getByRole("button", { name: action, exact: true }).click();
            if (optimizerResponse) {
              const { public_configuration } = await (await optimizerResponse).json();
              expect(public_configuration.legacy).toMatchObject({
                state: "no_declaration",
                event_id: contacts?.id,
              });
            }
            await expect(page.getByRole("heading", { name: "Review changes" })).toBeVisible();
            if (mode === "independent")
              await page.getByRole("button", { name: "Review eligible lists only" }).click();
          }
        }

        const apply = page.getByRole("button", { name: "Apply configuration", exact: true });
        if (mode === "conflict") {
          expect(fixture.newer_event).toBeDefined();
          relays.versions.set(10002, fixture.newer_event!);
          await apply.click();
          await expect(page.getByText(/The relay check changed your review/)).toBeVisible();
          expect(signed).toHaveLength(0);
          expect(relays.sent).toHaveLength(0);
          return;
        }
        if (mode === "legacy" || mode === "missing" || mode === "recreation")
          await authorizeCreation(page);
        else await apply.click();
        await expect(page.getByText("Sample verified", { exact: true })).toBeVisible();
        expect(verifyResponses).toEqual([200]);
        expect(signed.map(({ kind }) => kind)).toEqual([10002]);
        expect(relays.accepted.length).toBeGreaterThanOrEqual(2);
        if (mode === "legacy")
          expect(relays.versions.get(3)).toEqual(fixture.events.find(({ kind }) => kind === 3));
        if (mode === "replacement") {
          expect(relays.sent.some(({ url }) => url === customOutbox)).toBe(true);
          await page.getByRole("button", { name: "Back to my relays" }).click();
          await expect(
            page
              .getByRole("region", { name: "Your relays" })
              .getByRole("row")
              .filter({ hasText: customOutbox })
          ).toBeVisible();
          await page.getByText("Publication history", { exact: true }).click();
          await page.getByText("Previous relay list", { exact: true }).click();
          await page.getByRole("button", { name: "Review previous relay list" }).click();
          await page.getByRole("button", { name: "Validate draft" }).click();
          await expect(page.getByRole("heading", { name: "Review changes" })).toBeVisible();
          expect(optimizerRequests.at(-1)?.desired_relays?.public_outbox).toEqual([
            "wss://out.example",
          ]);
          expect(signed).toHaveLength(1);
          const previousTime = signed[0]!.created_at * 1000;
          await page.clock.setFixedTime(new Date(previousTime));
          await apply.click();
          await expect(page.getByText("Waiting for a new relay-list timestamp…")).toBeVisible();
          await page.clock.setFixedTime(new Date(previousTime + 1000));
          await expect(page.getByText("Sample verified", { exact: true })).toBeVisible();
          expect(signed).toHaveLength(2);
          expect(signed[1]?.created_at).toBeGreaterThan(signed[0]!.created_at);
          expect(signed[1]?.tags).toContainEqual(["r", "wss://out.example", "write"]);
          expect(signed[1]?.tags).not.toContainEqual(["r", customOutbox, "write"]);
        }
        if (mode === "exclusion") {
          expect(
            optimizerRequests.some(({ desired_relays }) => desired_relays?.public_inbox?.length)
          ).toBe(true);
          expect(signed[0]?.tags).not.toContainEqual(["r", "wss://in.example", "read"]);
          expect(signed[0]?.tags).toContainEqual(["r", "wss://out.example", "write"]);
        }
        if (mode === "blocked-retry") {
          const sentCount = relays.sent.length;
          expect(sentCount).toBeGreaterThan(relays.accepted.length);
          expect(relays.sent.some(({ url }) => url === signedInboxOnly)).toBe(false);
          relays.versions.set(
            10006,
            newBlocklist(fixture.pubkey, " WSS://MEMBER.EXAMPLE.COM:443/relay ", sign)
          );
          await page.getByRole("button", { name: "Retry unaccepted relays" }).click();
          await expect(
            page.getByRole("alert").filter({ hasText: "The signed list contains a relay" })
          ).toBeVisible();
          await expect(page.getByRole("button", { name: "Retry unaccepted relays" })).toHaveCount(
            0
          );
          expect(relays.sent).toHaveLength(sentCount);
        }
        if (process.env.RELAY_MANAGER_ARTIFACTS) {
          await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
          await page.screenshot({
            path: info.outputPath(`go-api-${mode}.png`),
            fullPage: true,
            animations: "disabled",
          });
        }
      } finally {
        await readback.close();
      }
    });
  }
});

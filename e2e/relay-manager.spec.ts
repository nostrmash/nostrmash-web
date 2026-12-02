import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { schnorr } from "@noble/curves/secp256k1";
import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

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
  if (!(await input.isVisible())) await page.getByText("Switch account", { exact: true }).click();
  await input.fill(pubkey);
  await page.getByRole("button", { name: "Inspect account", exact: true }).click();
}

test.use({ video: process.env.RELAY_MANAGER_ARTIFACTS ? "on" : "off" });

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
        const [type, value] = JSON.parse(String(data));
        if (type === "REQ") {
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
    await expect(page.getByText("Your public inbox has one relay.")).toBeVisible();
    await page.getByRole("button", { name: "Optimize my relays" }).click();
    const roles = page.getByText("Roles to optimize", { exact: true });
    await roles.click();
    await page.getByRole("checkbox", { name: "Public outbox" }).uncheck();
    await roles.click();
    await page.getByRole("button", { name: "Get recommendations" }).click();
    await expect(page.getByRole("heading", { name: "Review changes" })).toBeVisible();
    await expect(page.getByText("Add", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("Remove", { exact: true }).first()).toBeVisible();
    expect(signed).toHaveLength(0);
    await page.getByRole("button", { name: "Connect a signer" }).click();
    await expect(page.getByText("Signer owns this account")).toBeVisible();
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
    await page.getByRole("button", { name: "Finish and refresh account" }).click();
    const current = page.getByRole("region", { name: "Current configuration" });
    await expect(current.getByText(nextRelay, { exact: true }).first()).toBeVisible();
    await page.getByText("Publication history", { exact: true }).click();
    await expect(page.getByRole("button", { name: "Recheck event" })).toBeVisible();
    await page.reload();
    await page.getByText("Publication history", { exact: true }).click();
    await page.getByRole("button", { name: "Recheck event" }).click();
    await expect(page.getByText("The published event was verified in the sample.")).toBeVisible();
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
    await page.getByRole("textbox", { name: "Inspect an account" }).fill("not-a-public-key");
    await page.getByRole("button", { name: "Inspect account", exact: true }).click();
    await expect(
      page.getByText("Enter a valid npub, nprofile or 64-character public key.")
    ).toBeVisible();
    await inspect(page, `nostr:${readOnlyPubkey}`);
    await expect(page.getByRole("heading", { name: "Public Observer" })).toBeVisible();
    await expect(page.getByText("Read-only", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Optimize my relays" }).click();
    await page.getByRole("radio", { name: /^Privacy/ }).check();
    await expect(page.getByText(/DM privacy depends on verified relay behavior/)).toBeVisible();
    await page.getByRole("button", { name: "Get recommendations" }).click();
    await expect(page.getByText("Unsafe or incomplete proposal")).toBeVisible();
    await page.getByRole("button", { name: "Connect a signer" }).click();
    await expect(page.getByText(/Connected to another account/)).toBeVisible();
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
    await expect(page.getByText(/Connected to another account/)).toBeVisible();
    await expect(page.getByRole("heading", { name: "Review changes" })).toHaveCount(0);
    expect(signed).toHaveLength(0);
  });

  test("discards approval when a newer source appears during review", async ({ page }) => {
    const signed = await connectFixtureSigner(page);
    let latest = sourceEvent;
    await page.routeWebSocket(/^wss:\/\/(purplepag\.es|relay\.damus\.io|nos\.lol)\/?$/, (relay) => {
      relay.onMessage((data) => {
        const [type, id] = JSON.parse(String(data));
        expect(type).toBe("REQ");
        relay.send(JSON.stringify(["EVENT", id, latest]));
        relay.send(JSON.stringify(["EOSE", id]));
      });
    });
    await page.route("**/api/relay-manager/config?*", async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      data.sources[0].canonical_event_id = sourceEvent.id;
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
    await page.getByRole("button", { name: "Connect a signer" }).click();
    await page.getByRole("button", { name: "Optimize my relays" }).click();
    await page.getByRole("button", { name: "Get recommendations" }).click();
    await expect(page.getByRole("heading", { name: "Review changes" })).toBeVisible();
    latest = signFixture({
      ...sourceEvent,
      created_at: sourceEvent.created_at + 20,
      tags: [...sourceEvent.tags, ["updated", currentRelay]],
    });
    await page.getByRole("button", { name: "Apply configuration" }).click();
    await expect(
      page.getByText(
        "The latest relay evidence changed the proposal. Review the updated changes and apply again."
      )
    ).toBeVisible();
    expect(signed).toHaveLength(0);
  });
});

async function controlledRelays(
  page: Page,
  initial: SignedEvent[],
  options: { authenticated?: boolean; rejectKind?: number } = {}
) {
  const versions = new Map(initial.map((event) => [event.kind, event]));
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
          for (const event of versions.values()) {
            if (
              filters.some(
                (filter) =>
                  filter.kinds?.includes(event.kind) &&
                  (!filter.ids || filter.ids.includes(event.id))
              )
            ) {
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
          if (message.kind === options.rejectKind) {
            frame("OK", message.id, false, "restricted: controlled relay denied publication");
            return;
          }
          versions.set(message.kind, message);
          frame("OK", message.id, true, "");
        }
      }
    });
  });
  return { versions, sent, auth };
}

async function setupReview(page: Page, action: string) {
  await page.getByRole("button", { name: action, exact: true }).click();
  await page.getByRole("button", { name: "Preview relay configuration" }).click();
  await expect(page.getByRole("heading", { name: "Review changes" })).toBeVisible();
}

async function authorizeCreation(page: Page) {
  await page.getByRole("button", { name: "Apply configuration", exact: true }).click();
  const confirm = page.getByRole("button", { name: "Authorize and apply configuration" });
  await expect(confirm).toBeDisabled();
  await page.getByRole("checkbox", { name: /I authorize the listed changes/ }).check();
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
      "Your account uses a legacy relay configuration. Set up modern inbox and outbox relays."
    )
  ).toBeVisible();
  const current = page.getByRole("region", { name: "Current configuration" });
  await expect(current.getByText("Read", { exact: true })).toBeVisible();
  await expect(current.getByText("Read and write", { exact: true })).toHaveCount(2);
  if (process.env.RELAY_MANAGER_ARTIFACTS) {
    await page.screenshot({
      path: info.outputPath("legacy-current-desktop.png"),
      animations: "disabled",
    });
  }
  await setupReview(page, "Upgrade my relay configuration");
  await page.getByRole("button", { name: "Connect this account’s signer" }).click();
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
  await page.goto(`/relays/manager?viewer=${pubkey}`);
  await expect(
    page.getByText(
      "No public relay list found. Your Nostr client may still have locally configured relays."
    )
  ).toBeVisible();
  await page.getByRole("button", { name: "Connect a signer" }).click();
  await setupReview(page, "Set up my relays");
  if (process.env.RELAY_MANAGER_ARTIFACTS) {
    await page.screenshot({
      path: info.outputPath("first-list-review-mobile.png"),
      fullPage: true,
      animations: "disabled",
    });
  }
  await authorizeCreation(page);
  await expect(page.getByText("Every updated list was accepted or read back.")).toBeVisible();
  expect(signed.map(({ kind }) => kind)).toEqual([10002]);
  expect(relays.versions.get(10002)?.tags).toEqual([
    ["r", nextRelay, "read"],
    ["r", sharedOutbox, "write"],
  ]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  if (process.env.RELAY_MANAGER_ARTIFACTS) {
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
  await page.getByRole("button", { name: "Connect a signer" }).click();
  await page.getByRole("button", { name: "Edit configuration" }).click();
  await page.getByRole("textbox", { name: "Relay address" }).fill(customOutbox);
  await page.getByRole("button", { name: "Add relay" }).click();
  await page.getByRole("button", { name: "Remove relay.damus.io" }).click();
  await page.getByRole("button", { name: "Undo change" }).click();
  await page.getByRole("button", { name: "Remove relay.damus.io" }).click();
  await page.getByRole("button", { name: "Validate draft" }).click();
  await page.getByText("Relays used to check and publish", { exact: true }).click();
  await page.getByRole("checkbox", { name: /Allow my signer to authenticate/ }).check();
  await expect(page.getByText("studio.example.com", { exact: true })).toBeVisible();
  if (process.env.RELAY_MANAGER_ARTIFACTS) {
    await page.screenshot({
      path: info.outputPath("manual-review-desktop.png"),
      fullPage: true,
      animations: "disabled",
    });
  }
  await page.getByRole("button", { name: "Apply configuration", exact: true }).click();
  await expect(page.getByText("Every updated list was accepted or read back.")).toBeVisible();
  expect(relays.auth.length).toBeGreaterThan(0);
  expect(new Set(relays.auth.map(({ kind }) => kind))).toEqual(new Set([22242]));
  expect(signed.filter(({ kind }) => kind !== 22242)).toHaveLength(1);
  expect(relays.sent.find(({ url }) => url === customOutbox)?.event.tags).toEqual([
    ["custom", "keep"],
    ["r", currentRelay, "read"],
    ["r", customOutbox, "write"],
  ]);
});

test("distinguishes an explicitly empty list and replaces the signed source", async ({ page }) => {
  const pubkey = fixtureAccounts.empty;
  const signed = await connectFixtureSigner(page, { signerPubkey: pubkey });
  await controlledRelays(page, [fixtureSource(pubkey)!]);
  await page.goto(`/relays/manager?viewer=${pubkey}`);
  await expect(page.getByText("Your published relay list is empty.")).toBeVisible();
  await page.getByRole("button", { name: "Connect a signer" }).click();
  await page.getByRole("button", { name: "Optimize my relays" }).click();
  await page.getByRole("button", { name: "Get recommendations" }).click();
  await page.getByRole("button", { name: "Apply configuration", exact: true }).click();
  await expect(page.getByText("Sample verified", { exact: true })).toBeVisible();
  expect(signed[0]?.tags).toContainEqual(["custom", "keep"]);
});

test("revalidates only the selected eligible group before applying", async ({ page }) => {
  const pubkey = fixtureAccounts.partial;
  const signed = await connectFixtureSigner(page, { signerPubkey: pubkey });
  await controlledRelays(page, [fixtureSource(pubkey)!]);
  await page.goto(`/relays/manager?viewer=${pubkey}`);
  await page.getByRole("button", { name: "Connect a signer" }).click();
  await page.getByRole("button", { name: "Optimize my relays" }).click();
  await page.getByText("Roles to optimize", { exact: true }).click();
  await page.getByRole("checkbox", { name: /Search relays/ }).check();
  await page.getByRole("button", { name: "Get recommendations" }).click();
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
  await page.getByRole("button", { name: "Connect a signer" }).click();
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
  await page.getByRole("button", { name: "Connect a signer" }).click();
  await setupReview(page, "Upgrade my relay configuration");
  await page.getByRole("button", { name: "Apply configuration", exact: true }).click();
  await page.getByRole("checkbox", { name: /I authorize the listed changes/ }).check();
  relays.versions.set(
    10002,
    signFixture({ ...sourceEvent, pubkey, created_at: sourceEvent.created_at + 20 })
  );
  await page.getByRole("button", { name: "Authorize and apply configuration" }).click();
  await expect(page.getByText(/latest relay evidence changed the proposal/)).toBeVisible();
  expect(signed).toHaveLength(0);
  expect(relays.sent).toHaveLength(0);
});

test("reports separate list outcomes and blocks retry after a newer configuration appears", async ({
  page,
}) => {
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
  await page.getByRole("button", { name: "Connect a signer" }).click();
  await page.getByRole("button", { name: "Optimize my relays" }).click();
  await page.getByText("Roles to optimize", { exact: true }).click();
  await page.getByRole("checkbox", { name: /DM inbox/ }).check();
  await page.getByRole("button", { name: "Get recommendations" }).click();
  await authorizeCreation(page);
  await expect(page.getByText("1 of 2 lists were accepted or read back.")).toBeVisible();
  await expect(page.getByText("Publication rejected", { exact: true })).toBeVisible();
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

test("expires owner consent and removes the review when switching accounts", async ({ page }) => {
  const pubkey = fixtureAccounts["switch-approval"];
  const signed = await connectFixtureSigner(page, { signerPubkey: pubkey });
  const relays = await controlledRelays(page, []);
  const initialTime = Date.now();
  await page.clock.setFixedTime(initialTime);
  await page.goto(`/relays/manager?viewer=${pubkey}`);
  await page.getByRole("button", { name: "Connect a signer" }).click();
  await setupReview(page, "Set up my relays");
  await page.getByRole("button", { name: "Apply configuration", exact: true }).click();
  await page.getByRole("checkbox", { name: /I authorize the listed changes/ }).check();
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
  await page.getByRole("button", { name: "Connect a signer" }).click();
  await page.getByRole("button", { name: "Optimize my relays" }).click();
  await page.getByRole("button", { name: "Get recommendations" }).click();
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
      const [type, message] = JSON.parse(String(data));
      if (type === "REQ") {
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
  await page.getByRole("button", { name: "Connect a signer" }).click();
  await page.getByRole("button", { name: "Optimize my relays" }).click();
  await page.getByRole("button", { name: "Get recommendations" }).click();
  await page.getByRole("button", { name: "Apply configuration", exact: true }).click();
  await expect.poll(() => sends).toBeGreaterThan(0);
  await inspect(page, readOnlyPubkey);
  await expect(page.getByRole("heading", { name: "Public Observer" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Publication outcome" })).toHaveCount(0);
  expect(verified).toBe(0);
});

test.describe("Go API integration", () => {
  const fixturesPath = process.env.RELAY_MANAGER_REAL_FIXTURES;
  test.skip(
    !fixturesPath,
    "Requires the isolated backend fixtures supplied by the backend repository."
  );

  for (const [mode, action] of [
    ["legacy", "Upgrade my relay configuration"],
    ["missing", "Set up my relays"],
    ["recreation", "Review restoration"],
    ["replacement", "Edit configuration"],
    ["empty", "Optimize my relays"],
  ] as const) {
    test(`applies ${mode} against the Go optimizer and controlled relays`, async ({
      page,
    }, info) => {
      const fixture = JSON.parse(readFileSync(fixturesPath!, "utf8"))[mode] as {
        pubkey: string;
        events: SignedEvent[];
        synthetic_test_key: string;
      };
      expect(process.env.PLAYWRIGHT_API_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(Buffer.from(schnorr.getPublicKey(fixture.synthetic_test_key)).toString("hex")).toBe(
        fixture.pubkey
      );
      if (mode === "missing") await page.setViewportSize({ width: 390, height: 844 });
      const signed = await connectFixtureSigner(page, {
        signerPubkey: fixture.pubkey,
        sign: (event) => {
          expect(event.pubkey).toBe(fixture.pubkey);
          const digest = createHash("sha256")
            .update(
              JSON.stringify([
                0,
                event.pubkey,
                event.created_at,
                event.kind,
                event.tags,
                event.content,
              ])
            )
            .digest();
          return {
            ...event,
            id: digest.toString("hex"),
            sig: Buffer.from(schnorr.sign(digest, fixture.synthetic_test_key)).toString("hex"),
          };
        },
      });
      const relays = await controlledRelays(page, fixture.events);
      const verifier = process.env.RELAY_MANAGER_REAL_VERIFIER;
      expect(verifier).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const readback = await readbackRelays(relays.sent);
      try {
        await page.route("**/api/relay-manager/verify", async (route) => {
          const { event } = route.request().postDataJSON() as { event: SignedEvent };
          const response = await page.request.post(`${verifier}/api/v1/relays/verify`, {
            data: { event, relays: readback.targets },
          });
          await route.fulfill({ response });
        });
        await page.goto(`/relays/manager?viewer=${fixture.pubkey}`);
        await page.getByRole("button", { name: "Connect a signer" }).click();
        await page.getByRole("button", { name: action, exact: true }).click();
        if (mode === "replacement") {
          await page.getByRole("textbox", { name: "Relay address" }).fill(customOutbox);
          await page.getByRole("button", { name: "Add relay" }).click();
          const outbox = fixture.events[0]?.tags.find(
            ([name, , marker]) => name === "r" && marker === "write"
          )?.[1];
          if (outbox)
            await page.getByRole("button", { name: `Remove ${new URL(outbox).host}` }).click();
          await page.getByRole("button", { name: "Validate draft" }).click();
          await page.getByRole("button", { name: "Apply configuration", exact: true }).click();
        } else {
          await page
            .getByRole("button", {
              name: mode === "empty" ? "Get recommendations" : "Preview relay configuration",
            })
            .click();
          await expect(page.getByRole("heading", { name: "Review changes" })).toBeVisible();
          if (mode === "empty")
            await page.getByRole("button", { name: "Apply configuration", exact: true }).click();
          else await authorizeCreation(page);
        }
        await expect(page.getByText("Sample verified", { exact: true })).toBeVisible();
        expect(signed.map(({ kind }) => kind)).toEqual([10002]);
        expect(relays.sent.length).toBeGreaterThan(0);
        if (mode === "legacy") expect(relays.versions.get(3)).toEqual(fixture.events[0]);
        if (mode === "replacement")
          expect(relays.sent.some(({ url }) => url === customOutbox)).toBe(true);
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

import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

import type {
  OptimizeRequest,
  RelayPlan,
  SignedEvent,
  UnsignedEvent,
} from "../lib/api/schemas/relay-manager";
import {
  currentRelay,
  fixtureAccounts,
  fixtureSource,
  managerFixture,
  matchesFixtureFilter,
  nextRelay,
  readOnlyPubkey,
  signFixture,
} from "./relay-manager-fixture.mjs";

const account = fixtureAccounts.manual;
const posts = fixtureSource(account)!;
const messages = list(10050, currentRelay);
const search = list(10007, currentRelay);
const newMailbox = "wss://message-backup.example/inbox";
const setupPath = `/relays/manager?viewer=${account}`;

function list(kind: number, url: string, created_at = posts.created_at) {
  return signFixture({ kind, pubkey: account, created_at, tags: [["relay", url]], content: "" });
}

async function setup(
  page: Page,
  initial: SignedEvent[],
  actionable: number[],
  options: { reject?: string; holdCheck?: boolean; block?: number } = {}
) {
  const versions = new Map(initial.map((event) => [event.kind, event]));
  const signed: UnsignedEvent[] = [];
  const sent: { url: string; event: SignedEvent }[] = [];
  const inputs: OptimizeRequest[] = [];
  let releaseCheck = () => {};
  const wait = options.holdCheck
    ? new Promise<void>((resolve) => {
        releaseCheck = resolve;
      })
    : undefined;
  const accepted = new Map<string, Set<string>>();
  await page.exposeFunction("signSetupEvent", (event: UnsignedEvent) => {
    signed.push(event);
    return signFixture(event);
  });
  await page.addInitScript((pubkey) => {
    Object.defineProperty(window, "nostr", {
      value: {
        getPublicKey: async () => pubkey,
        signEvent: (event: UnsignedEvent) =>
          (
            window as unknown as { signSetupEvent: (event: UnsignedEvent) => Promise<SignedEvent> }
          ).signSetupEvent(event),
      },
    });
  }, account);
  await page.route("**/api/relay-manager/**", async (route) => {
    const url = new URL(route.request().url());
    const pubkey = url.searchParams.get("pubkey") ?? account;
    const operation = url.pathname.split("/").at(-1);
    if (operation === "profile")
      return route.fulfill({
        json: { pubkey, display_name: pubkey === account ? "Avery Morgan" : "Jules Rivera" },
      });
    if (operation === "config") {
      const fixture = await managerFixture(
        new URL(`https://test.example/api/v1/profiles/${pubkey}/relay-config`),
        async () => ({})
      );
      return route.fulfill({ json: fixture });
    }
    if (operation === "optimize") {
      const input = route.request().postDataJSON() as OptimizeRequest;
      inputs.push(input);
      const plan = (await managerFixture(
        new URL("https://test.example/api/v1/relays/optimize"),
        async () => input
      )) as RelayPlan;
      const groups = plan.proposal.event_groups ?? [];
      for (const group of groups) {
        if (group.coordinate.kind === options.block) {
          group.constraints_satisfied = false;
          group.status = "constraints_unsatisfied";
          group.operation = "none";
          group.blocking_reasons = [
            { code: "capacity", text: "The service could not find a suitable search relay." },
          ];
          delete group.event;
        } else if (!actionable.includes(group.coordinate.kind)) {
          group.status = "unchanged";
          group.operation = "unchanged";
          group.structurally_valid = true;
          group.constraints_satisfied = true;
          group.blocking_reasons = [];
          delete group.event;
        }
      }
      plan.proposal.scope_validated = groups.every(
        ({ constraints_satisfied }) => constraints_satisfied
      );
      await route.fulfill({ json: plan });
      return;
    }
    if (operation === "verify") {
      const { event, relays } = route.request().postDataJSON() as {
        event: SignedEvent;
        relays: string[];
      };
      const count = relays.filter((url) => accepted.get(event.id)?.has(url)).length;
      return route.fulfill({
        json: {
          signature_valid: true,
          event_id: event.id,
          retrieved_count: count,
          exact_retrieved_count: count,
          latest_agreement_count: count,
          latest_agreement: count === relays.length,
          partial: count < relays.length,
          sample_verified: count === relays.length,
          sample_agreement: count === relays.length,
          note: "Controlled read-back",
          relays: relays.map((relay_url) => {
            const seen = Boolean(accepted.get(event.id)?.has(relay_url));
            return {
              relay_url,
              outcome: seen ? "verified" : "unconfirmed",
              retrieved: seen,
              latest_verified: seen,
              latest_agrees: seen,
            };
          }),
        },
      });
    }
    return route.continue();
  });
  await page.routeWebSocket(/^wss:\/\//, (socket) => {
    const url = socket.url().replace(/\/$/, "");
    let closed = false;
    socket.onClose(() => {
      closed = true;
    });
    const send = (...parts: unknown[]) => socket.send(JSON.stringify(parts));
    socket.onMessage(async (raw) => {
      const [type, message, ...filters] = JSON.parse(String(raw)) as [
        string,
        SignedEvent | string,
        ...{ authors?: string[] }[],
      ];
      if (type === "REQ") {
        // Hold one account's check while navigating away, without slowing the next account.
        if (wait && filters.some((filter) => filter.authors?.includes(account))) await wait;
        if (closed) return;
        for (const event of versions.values()) {
          if (
            event.id &&
            (event.created_at <= posts.created_at ||
              accepted.get(event.id)?.has(url) ||
              event.tags[0]?.[1] === newMailbox) &&
            filters.some((filter) => matchesFixtureFilter(event, filter))
          )
            send("EVENT", message, event);
        }
        send("EOSE", message);
      } else if (type === "EVENT") {
        const event = message as SignedEvent;
        sent.push({ url, event });
        if (url === options.reject) {
          send("OK", event.id, false, "restricted: controlled relay denied publication");
          return;
        }
        const destinations = accepted.get(event.id) ?? new Set<string>();
        destinations.add(url);
        accepted.set(event.id, destinations);
        versions.set(event.kind, event);
        send("OK", event.id, true, "");
      }
    });
  });
  return { versions, signed, sent, inputs, releaseCheck };
}

async function open(page: Page) {
  await page.goto("/relays/manager");
  await page.getByRole("button", { name: "Connect a signer", exact: true }).click();
}

function row(page: Page, label: string) {
  return page
    .getByRole("list", { name: "Relay setup by purpose" })
    .getByRole("listitem")
    .filter({ hasText: label });
}

async function switchAccount(page: Page) {
  await page.getByText("Switch account", { exact: true }).click();
  await page.getByRole("textbox", { name: "Inspect another account" }).fill(readOnlyPubkey);
  await page.getByRole("button", { name: "Inspect account", exact: true }).click();
  await expect(page.getByText("Jules Rivera", { exact: true })).toBeVisible();
}

test("reconciles an empty index with a signed message list and a saved receipt", async ({
  page,
}) => {
  const fixture = await setup(page, [posts, messages], []);
  await page.addInitScript((event) => {
    localStorage.setItem(
      `nostrmash:relay-publication:${event.pubkey}`,
      JSON.stringify([
        {
          id: event.id,
          kind: event.kind,
          created_at: event.created_at,
          operation: "creation",
          receipts: [{ url: "wss://receipt-relay.example", outcome: "accepted" }],
        },
      ])
    );
  }, messages);
  await page.goto(setupPath);
  await expect(row(page, "Messages")).toHaveText(/Published/);
  await expect(row(page, "Search")).toHaveText(/Optional, not set up/);
  await expect(page.getByRole("heading", { name: "No changes suggested" })).toBeVisible();
  expect(fixture.inputs[0]?.source_events?.some(({ id }) => id === messages.id)).toBe(true);
  await page.getByRole("button", { name: "Current relays" }).click();
  await expect(
    page.getByRole("heading", { name: "Messages", exact: true }).locator("..")
  ).toContainText(currentRelay);
});

test("shows uncertainty if a saved publication cannot be found in the finished sample", async ({
  page,
}) => {
  const fixture = await setup(page, [posts], [10050]);
  await page.addInitScript((event) => {
    localStorage.setItem(
      `nostrmash:relay-publication:${event.pubkey}`,
      JSON.stringify([
        {
          id: event.id,
          kind: event.kind,
          created_at: event.created_at,
          operation: "creation",
          receipts: [{ url: "wss://receipt-relay.example", outcome: "accepted" }],
        },
      ])
    );
  }, messages);
  await page.goto(setupPath);
  await expect(row(page, "Messages")).toHaveText(/Couldn’t confirm/);
  await expect(
    page.getByRole("heading", { name: "Some lists couldn’t be confirmed" })
  ).toBeVisible();
  expect(fixture.inputs.every(({ roles }) => !roles?.includes("dm_inbox"))).toBe(true);
});

test("offers Messages and Search together and signs each selected list once", async ({ page }) => {
  const fixture = await setup(page, [posts, messages, search], [10050, 10007]);
  await open(page);
  await expect(row(page, "Messages")).toHaveText(/Suggestion available/);
  await expect(row(page, "Search")).toHaveText(/Suggestion available/);
  await page.getByRole("button", { name: "Review 2 suggestions" }).click();
  await expect(page.getByText("1 of 2 suggestions")).toBeVisible();
  await expect(page.getByText(currentRelay, { exact: true }).first()).toBeVisible();
  await page.getByRole("button", { name: "Include messages change" }).click();
  await expect(page.getByText("2 of 2 suggestions")).toBeVisible();
  await page.getByRole("button", { name: "← Back" }).click();
  await expect(page.getByText("Your choice: Included")).toBeVisible();
  await page.getByRole("button", { name: "Include messages change" }).click();
  await page.getByRole("button", { name: "Include search change" }).click();
  expect(fixture.signed).toHaveLength(0);
  const sign = page.getByRole("button", { name: "Sign and publish 2 relay lists" });
  await expect(sign).toBeEnabled();
  await sign.click({ clickCount: 2 });
  await expect(
    page.getByRole("heading", { name: "Your updates reached the relays" })
  ).toBeVisible();
  expect(fixture.signed.map(({ kind }) => kind).sort()).toEqual([10007, 10050]);
  expect(new Set(fixture.sent.map(({ event }) => event.id)).size).toBe(2);
});

test("a blocked list leaves an eligible suggestion available", async ({ page }) => {
  const fixture = await setup(page, [posts, messages, search], [10050, 10007], { block: 10007 });
  await open(page);
  await page.getByRole("button", { name: "Review message relays" }).click();
  await expect(page.getByRole("button", { name: "Sign and publish message relays" })).toBeEnabled();
  expect(fixture.inputs.at(-1)?.roles).toEqual(["dm_inbox"]);
  expect(fixture.signed).toHaveLength(0);
});

test("shows a newer source difference and requires a fresh signing decision", async ({ page }) => {
  const fixture = await setup(page, [posts, messages], [10050]);
  await open(page);
  await page.getByRole("button", { name: "Review message relays" }).click();
  const sign = page.getByRole("button", { name: "Sign and publish message relays" });
  await expect(sign).toBeEnabled();
  fixture.versions.set(10050, list(10050, newMailbox, posts.created_at + 1));
  await sign.click();
  await expect(page.getByText("What changed during the final check")).toBeVisible();
  await expect(page.getByText(newMailbox, { exact: true }).first()).toBeVisible();
  expect(fixture.signed).toHaveLength(0);
  await sign.click();
  await expect(
    page.getByRole("heading", { name: "Your updates reached the relays" })
  ).toBeVisible();
  expect(fixture.signed).toHaveLength(1);
});

test("retries only unaccepted destinations using the same signed event", async ({ page }) => {
  const options = { reject: nextRelay as string | undefined };
  const fixture = await setup(page, [posts, messages], [10050], options);
  await open(page);
  await page.getByRole("button", { name: "Review message relays" }).click();
  await page.getByRole("button", { name: "Sign and publish message relays" }).click();
  await expect(
    page.getByRole("heading", { name: "Some relays still need the update" })
  ).toBeVisible();
  options.reject = undefined;
  const count = fixture.sent.length;
  await page.getByRole("button", { name: "Retry pending relays" }).click();
  await expect(
    page.getByRole("heading", { name: "Your updates reached the relays" })
  ).toBeVisible();
  expect(fixture.signed).toHaveLength(1);
  expect(fixture.sent.slice(count).map(({ url }) => url)).toEqual([nextRelay]);
  expect(new Set(fixture.sent.map(({ event }) => event.id)).size).toBe(1);
  await page.getByRole("button", { name: "History" }).click();
  await expect(page.getByRole("heading", { name: "Publication history" })).toBeVisible();
  await expect(page.getByText(/of \d accepted/)).toBeVisible();
});

test("switching accounts while checking or reviewing clears the previous account's decisions", async ({
  page,
}) => {
  const held = await setup(page, [posts, messages], [10050], { holdCheck: true });
  await open(page);
  await expect(page.getByRole("heading", { name: "Checking your relay lists" })).toBeVisible();
  await switchAccount(page);
  held.releaseCheck();
  await expect(page.getByRole("button", { name: "Review message relays" })).toHaveCount(0);
  await page.goto(setupPath);
  await page.getByRole("button", { name: "Review message relays" }).click();
  await expect(page.getByRole("heading", { name: "Review message relays" })).toBeVisible();
  await switchAccount(page);
  await expect(page.getByRole("heading", { name: "Review message relays" })).toHaveCount(0);
  expect(held.signed).toHaveLength(0);
  expect(held.sent).toHaveLength(0);
});

for (const viewport of [
  { width: 1440, height: 960 },
  { width: 390, height: 844 },
]) {
  test(`rendered journey at ${viewport.width}px`, async ({ page, browser }, testInfo) => {
    await page.setViewportSize(viewport);
    const fixture = await setup(page, [posts, messages], [10050], {
      holdCheck: true,
      reject: nextRelay,
    });
    const output = process.env.RELAY_MANAGER_JOURNEY_CAPTURES;
    const capture = async (label: string, target = page) => {
      await expect
        .poll(() => target.evaluate(() => document.documentElement.scrollWidth))
        .toBe(viewport.width);
      if (output) {
        await target.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
        await target.screenshot({
          path: `${output}/${viewport.width}-${label}.png`,
          fullPage: true,
          style: "nextjs-portal { display: none; }",
          animations: "disabled",
        });
      } else
        await testInfo.attach(`${viewport.width}-${label}`, {
          body: await target.screenshot({ animations: "disabled" }),
          contentType: "image/png",
        });
    };
    await open(page);
    await expect(page.getByRole("heading", { name: "Checking your relay lists" })).toBeVisible();
    await capture("checking");
    fixture.releaseCheck();
    const review = page.getByRole("button", { name: "Review message relays" });
    await expect(review).toBeInViewport();
    await capture("one-suggestion");
    await review.click();
    await expect(page.getByRole("heading", { name: "Review message relays" })).toBeVisible();
    const sign = page.getByRole("button", { name: "Sign and publish message relays" });
    await expect(sign).toBeInViewport();
    await expect(page.getByText(nextRelay, { exact: true }).first()).toBeVisible();
    await expect(page.getByText(currentRelay, { exact: true }).first()).toBeVisible();
    await capture("signing-review");
    await sign.click();
    await expect(
      page.getByRole("heading", { name: "Some relays still need the update" })
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Retry pending relays" })).toBeInViewport();
    await capture("partial-publication");

    const calmContext = await browser.newContext({ viewport });
    const calm = await calmContext.newPage();
    await calm.setViewportSize(viewport);
    await setup(calm, [posts, messages], []);
    await calm.goto(setupPath);
    await expect(calm.getByRole("heading", { name: "No changes suggested" })).toBeVisible();
    await capture("no-suggestions", calm);
    const results = await new AxeBuilder({ page: calm }).include("main").analyze();
    expect(results.violations).toEqual([]);
    await calmContext.close();
  });
}

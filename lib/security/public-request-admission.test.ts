import { expect, it } from "vitest";
import { encodeNprofile } from "@/lib/nostr/nip19";
import { publicRequestStatus } from "./public-request-admission";

const status = (path: string, method = "GET") =>
  publicRequestStatus(method, new URL("https://example.test" + path));

it("rejects malformed identifiers and oversized or ambiguous parameters before orchestration", () => {
  expect(status("/profiles/%ZZ")).toBe(404);
  expect(status("/notes/no-such-id")).toBe(404);
  expect(status("/hashtags/invalid%2Ftag/notes")).toBe(404);
  expect(status("/search?q=one&q=two")).toBe(400);
  expect(status("/search?q=" + "a".repeat(1025))).toBe(400);
  expect(status("/notes/" + "a".repeat(64) + "?replies_cursor=" + "x".repeat(2049))).toBe(400);
});

it("keeps ordinary public exploration, metadata routes, feeds and writes available", () => {
  expect(status("/profiles/" + "A".repeat(64))).toBeUndefined();
  expect(status("/search?q=some+terms&tab=notes&cursor=valid")).toBeUndefined();
  expect(status("/hashtags/%23nostr/notes?cursor=valid")).toBeUndefined();
  expect(status("/notes/x/opengraph-image")).toBeUndefined();
  expect(status("/feeds/hashtags/nostr/xml")).toBeUndefined();
  expect(status("/api/relay-manager/optimize", "POST")).toBeUndefined();
  expect(status("/search?q=one&q=two", "POST")).toBeUndefined();
});

it("keeps valid NIP-19 identifiers with optional relay hints", () => {
  const pubkey = "a".repeat(64);
  const relays = Array.from(
    { length: 60 },
    (_, i) => `wss://relay-${i}.example.test/` + "a".repeat(20)
  );
  const identifier = encodeNprofile({ pubkey, relays })!;
  expect(identifier.length).toBeGreaterThan(4096);
  expect(status(`/profiles/${identifier}`)).toBeUndefined();
});

import { generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { describe, expect, it } from "vitest";

import { releaseAudience, releaseCommit } from "./release-identity";

const keys = await generateKeyPair("RS256");
const sha = "a".repeat(40);
const claims = {
  repository_id: "1459061535",
  workflow_ref: "nostrmash/nostrmash-web/.github/workflows/release-deploy.yml@refs/heads/main",
  ref: "refs/heads/main",
  event_name: "workflow_dispatch",
  environment: "production",
  iss: "https://token.actions.githubusercontent.com",
  aud: releaseAudience,
  sha,
};
async function credential(overrides: JWTPayload) {
  const token = await new SignJWT({ ...claims, ...overrides })
    .setProtectedHeader({ alg: "RS256" })
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(keys.privateKey);
  return `Bearer ${token}`;
}

describe("release identity", () => {
  it("accepts a signed production dispatch from protected main", async () => {
    expect(await releaseCommit(await credential({}), async () => keys.publicKey)).toBe(sha);
  });
  it.each([
    { repository_id: "0" },
    { workflow_ref: "other.yml" },
    { ref: "refs/heads/feature" },
    { environment: "preview" },
    { event_name: "pull_request" },
    { iss: "https://example.org" },
    { aud: "other" },
    { sha: "abc" },
  ])("denies mismatched claims", async (overrides) => {
    expect(
      await releaseCommit(await credential(overrides), async () => keys.publicKey)
    ).toBeUndefined();
  });
  it("rejects missing credentials and a different issuer key", async () => {
    const other = await generateKeyPair("RS256");
    expect(await releaseCommit(null)).toBeUndefined();
    expect(await releaseCommit(await credential({}), async () => other.publicKey)).toBeUndefined();
  });
});

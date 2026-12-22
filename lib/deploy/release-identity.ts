import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";

const issuer = "https://token.actions.githubusercontent.com";
const keys = createRemoteJWKSet(new URL("/.well-known/jwks", issuer));
export const releaseAudience = "https://nostrmash.com/ops/release-health";

export async function releaseCommit(authorization: string | null, getKey: JWTVerifyGetKey = keys) {
  if (!authorization?.startsWith("Bearer ") || authorization.length > 16_384) return;
  try {
    const { payload } = await jwtVerify(authorization.slice(7), getKey, {
      issuer,
      audience: releaseAudience,
      maxTokenAge: "10m",
      algorithms: ["RS256"],
      requiredClaims: ["exp", "iat", "sha"],
    });
    if (
      payload.repository_id === "1459061535" &&
      payload.workflow_ref ===
        "nostrmash/nostrmash-web/.github/workflows/release-deploy.yml@refs/heads/main" &&
      payload.ref === "refs/heads/main" &&
      payload.event_name === "workflow_dispatch" &&
      payload.environment === "production" &&
      typeof payload.sha === "string" &&
      /^[a-f0-9]{40}$/.test(payload.sha)
    )
      return payload.sha;
  } catch {
    // Invalid tokens and unavailable signing keys cannot authorize a probe.
  }
}

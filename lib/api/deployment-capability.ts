import { z } from "zod";

import { fetchApiJson, isApiError } from "@/lib/api/http";

const feature = z.object({
  support: z.enum(["supported", "temporarily_unavailable", "unsupported", "unknown"]),
  coverage: z.enum(["available", "partial", "unknown", "outside_retained_window", "empty"]),
});

const deployment = z.object({
  version: z.literal(1),
  features: z.object({
    search_and_discovery: feature.optional(),
    network_statistics: feature.optional(),
    communities: feature.optional(),
  }),
});

export async function getDeploymentCapabilities() {
  try {
    const body = await fetchApiJson<unknown>("/api/v1/capabilities", { timeoutMs: 1200 });
    const parsed = deployment.safeParse(body);
    return parsed.success
      ? ({ outcome: "reported", features: parsed.data.features } as const)
      : ({ outcome: "unknown" } as const);
  } catch (error) {
    if (isApiError(error) && error.status === 404) return { outcome: "unknown" } as const;
    return { outcome: "temporarily_unavailable" } as const;
  }
}

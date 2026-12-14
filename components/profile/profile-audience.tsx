import { fetchApiJson } from "@/lib/api/http";
import { z } from "zod";

const audienceMetric = z
  .object({
    status: z.enum(["ready", "pending", "stale", "unknown", "unavailable"]),
    count: z.number().int().nonnegative().optional(),
    observed_at: z.iso.datetime({ offset: true }).optional(),
    computed_at: z.iso.datetime({ offset: true }).optional(),
    policy: z.string().optional(),
  })
  .refine((value) => (value.status === "ready") === (value.count !== undefined));

const audience = z.object({
  version: z.literal("local-audience-v1"),
  observed: audienceMetric,
  qualified: audienceMetric,
});

type Metric = z.infer<typeof audienceMetric>;

function AudienceMeasure({ label, metric }: { label: string; metric?: Metric }) {
  const value =
    metric?.status === "ready"
      ? metric.count?.toLocaleString()
      : metric?.status === "pending"
        ? "Updating"
        : metric?.status === "stale"
          ? "Out of date"
          : metric?.status === "unknown"
            ? "Unknown"
            : "Unavailable";
  const asOf = metric?.computed_at ?? metric?.observed_at;
  return (
    <div>
      <dt className="text-ink-faint text-xs">{label}</dt>
      <dd className="text-ink mt-0.5 text-base font-medium tabular-nums">{value}</dd>
      {asOf && metric?.status === "ready" ? (
        <dd className="text-ink-muted text-xs">
          <time dateTime={asOf}>{asOf.slice(0, 10)} UTC</time>
        </dd>
      ) : null}
    </div>
  );
}

export async function ProfileAudience({ pubkey }: { pubkey: string }) {
  let payload: z.infer<typeof audience> | undefined;
  try {
    const raw = await fetchApiJson<unknown>(
      `/api/v1/profiles/${encodeURIComponent(pubkey)}/audience`,
      {
        cacheClass: "requestTime",
        timeoutMs: 1200,
      }
    );
    const parsed = audience.safeParse(raw);
    if (parsed.success) payload = parsed.data;
  } catch {
    // An older or unavailable backend leaves both measures unavailable.
  }

  return (
    <div className="mt-4">
      <dl className="flex flex-wrap gap-x-5 gap-y-2">
        <AudienceMeasure label="Observed followers" metric={payload?.observed} />
        <AudienceMeasure label="Qualified followers" metric={payload?.qualified} />
      </dl>
      <p className="text-ink-muted mt-1 text-xs">
        From follow lists indexed by NostrMash. Qualification describes graph signals.
      </p>
    </div>
  );
}

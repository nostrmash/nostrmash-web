import { fetchApiJson } from "@/lib/api/http";
import { recordDisplay } from "@/lib/security/display-outcome";
import { z } from "zod";

const audienceMetric = z
  .object({
    status: z.enum(["ready", "pending", "stale", "unknown", "unavailable"]),
    count: z.number().int().nonnegative().optional(),
    observed_at: z.iso.datetime({ offset: true }).optional(),
    computed_at: z.iso.datetime({ offset: true }).optional(),
    policy: z.string().optional(),
    expires_at: z.iso.datetime({ offset: true }).optional(),
    generation: z.number().int().positive().optional(),
  })
  .refine((value) => (value.status === "ready") === (value.count !== undefined));

const audience = z.object({
  version: z.literal("local-audience-v1"),
  observed: z.unknown().optional(),
  qualified: z.unknown().optional(),
  follows: z.unknown().optional(),
});

type Metric = z.infer<typeof audienceMetric>;

function parseMetric(raw: unknown): Metric | undefined {
  const parsed = audienceMetric.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

function readQualified(raw: unknown, observed?: Metric): Metric | undefined {
  const m = parseMetric(raw);
  if (m?.status !== "ready") return m;
  if (
    observed?.count === undefined ||
    m.count === undefined ||
    m.count > observed.count ||
    !m.generation ||
    !m.expires_at ||
    !m.computed_at ||
    !m.observed_at ||
    !m.policy?.startsWith("local-qualified-genuine-v1/")
  )
    return;
  const now = Date.now();
  const published = Date.parse(m.computed_at);
  if (
    Date.parse(m.observed_at) > published ||
    published > now ||
    Date.parse(m.expires_at) <= published
  )
    return;
  return Date.parse(m.expires_at) > now ? m : { status: "stale" };
}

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
  const asOf = metric?.generation
    ? metric.computed_at
    : (metric?.observed_at ?? metric?.computed_at);
  return (
    <div>
      <dt className="text-ink-faint text-xs">{label}</dt>
      <dd className="text-ink mt-0.5 text-base font-medium tabular-nums">{value}</dd>
      {asOf && metric?.status === "ready" ? (
        <dd className="text-ink-muted text-xs">
          <time dateTime={asOf}>
            {new Date(asOf).toISOString().slice(0, 16).replace("T", " ")} UTC
          </time>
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
    // An older or unavailable backend leaves the measures unavailable.
  }

  const observed = parseMetric(payload?.observed);
  const follows = z.number().int().nonnegative().safeParse(payload?.follows);
  const following: Metric | undefined = follows.success
    ? { status: "ready", count: follows.data, observed_at: observed?.observed_at }
    : payload
      ? { status: "unknown" }
      : undefined;
  const qualified = readQualified(payload?.qualified, observed);
  recordDisplay("qualified", qualified?.status ?? "unavailable");
  return (
    <div className="mt-4">
      <dl className="flex flex-wrap gap-x-5 gap-y-2">
        <AudienceMeasure label="Observed followers" metric={observed} />
        <AudienceMeasure label="Qualified followers" metric={qualified} />
        <AudienceMeasure label="Following" metric={following} />
      </dl>
      <p className="text-ink-muted mt-1 text-xs">
        Observed followers come from lists indexed by NostrMash. Qualified followers are within
        three follow steps of its trust seeds, excluding flagged spam. Following comes from this
        account’s signed list.
      </p>
    </div>
  );
}

import { addTelemetryBreadcrumb, captureSlowApiCall } from "@/lib/telemetry/sentry";

export async function traceApiCall<T>(spanName: string, operation: () => Promise<T>): Promise<T> {
  const startedAt = Date.now();
  try {
    const result = await operation();
    const durationMs = Date.now() - startedAt;
    if (durationMs > 800) {
      captureSlowApiCall(spanName, durationMs);
    }
    return result;
  } catch (error) {
    const durationMs = Date.now() - startedAt;
    console.error(`[trace] ${spanName} failed in ${durationMs}ms`, error);
    throw error;
  }
}

/** Record homepage fan-out for diagnosing slow or failed requests. */
export function traceHomeFanOut(callCount: number, details: Record<string, boolean | number>) {
  if (callCount <= 1) return;
  addTelemetryBreadcrumb("api", "Homepage logical data requests", { ...details, callCount });
}

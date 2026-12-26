import type { ApiErrorBody, ApiErrorDetails } from "@/lib/types/api";

function extractRequestId(
  body: ApiErrorBody | undefined,
  headerValue: string | null
): string | undefined {
  if (typeof headerValue === "string" && headerValue.trim().length > 0) {
    return headerValue.trim();
  }
  if (!body) return undefined;
  if (typeof body.request_id === "string" && body.request_id.length > 0) {
    return body.request_id;
  }
  const nested = body.error;
  if (nested && typeof nested === "object" && typeof nested.request_id === "string") {
    return nested.request_id;
  }
  return undefined;
}

function extractCode(body: ApiErrorBody | undefined): string | undefined {
  if (!body) return undefined;
  if (typeof body.code === "string") return body.code;
  if (typeof body.error === "object" && body.error && typeof body.error.code === "string") {
    return body.error.code;
  }
  return undefined;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly requestId?: string;
  readonly retryAfter?: string;
  readonly path: string;
  readonly body?: ApiErrorBody;
  readonly upstreamRay?: string;
  readonly lookupEvidence?: string;

  constructor(options: {
    status: number;
    message: string;
    path: string;
    code?: string;
    requestId?: string;
    retryAfter?: string;
    body?: ApiErrorBody;
    upstreamRay?: string;
    lookupEvidence?: string;
  }) {
    super(options.message);
    this.name = "ApiError";
    this.status = options.status;
    this.code = options.code;
    this.requestId = options.requestId;
    this.retryAfter = options.retryAfter;
    this.path = options.path;
    this.body = options.body;
    this.upstreamRay = options.upstreamRay;
    this.lookupEvidence = options.lookupEvidence;
  }

  get isNotFound(): boolean {
    return this.status === 404;
  }

  get isCompletedProfileMiss(): boolean {
    return (
      this.isNotFound && this.code === "not_found" && this.lookupEvidence === "completed-profile"
    );
  }

  get isRateLimited(): boolean {
    return this.status === 429;
  }

  get isLookupUnavailable(): boolean {
    return this.status === 503 && this.code === "lookup_unavailable";
  }

  static fromResponse(
    status: number,
    statusText: string,
    path: string,
    body: ApiErrorBody | undefined,
    requestIdHeader: string | null,
    message: string,
    retryAfter?: string,
    lookupEvidence?: string
  ): ApiError {
    return new ApiError({
      status,
      message: `API ${status}: ${message || statusText || "Unknown API error"}`,
      path,
      code: extractCode(body),
      requestId: extractRequestId(body, requestIdHeader),
      body,
      retryAfter,
      lookupEvidence,
    });
  }
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError;
}

export function rateLimitNotice(error: unknown): string | undefined {
  if (!isApiError(error) || !error.isRateLimited) return undefined;
  const delay = error.retryAfter;
  const seconds =
    delay && /^\d+$/.test(delay)
      ? Number(delay)
      : delay
        ? Math.ceil((Date.parse(delay) - Date.now()) / 1000)
        : 0;
  if (Number.isSafeInteger(seconds) && seconds > 0) {
    return `The index is busy. Try again in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`;
  }
  return "The index is busy. Try again shortly.";
}

export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = "name" in error ? String((error as { name?: unknown }).name) : "";
  return name === "AbortError" || name === "TimeoutError";
}

export function isApiTimeoutError(error: unknown): boolean {
  if (isAbortError(error)) return true;
  if (!(error instanceof Error)) return false;
  return /timed out|aborted|AbortError|TimeoutError/i.test(error.message);
}

export type { ApiErrorDetails };

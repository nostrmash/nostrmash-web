import type { z } from "zod";

import { captureSchemaDrift } from "@/lib/telemetry/sentry";

const HEX_64 = /^[0-9a-f]{64}$/i;

export function isHex64Identity(value: unknown): value is string {
  return typeof value === "string" && HEX_64.test(value.trim());
}

/**
 * Soft-parse API payloads. On failure, log and return the original value so the
 * UI can still degrade gracefully while the API evolves ahead of schemas.
 */
export function softParseApiPayload<TSchema extends z.ZodType>(
  schema: TSchema,
  value: unknown,
  context: string
): z.infer<TSchema> {
  const result = schema.safeParse(value);
  if (result.success) {
    return result.data;
  }

  const issues = result.error.issues.slice(0, 5);
  console.warn(`[schema] ${context} failed soft validation`, issues);
  captureSchemaDrift(context, issues);
  return value as z.infer<TSchema>;
}

/**
 * Fail closed when required identity strings are missing or are not hex64.
 * Malformed Nostr identities are not promoted into trusted evidence.
 */
export function parseEntityWithIdentity<TSchema extends z.ZodType>(
  schema: TSchema,
  value: Record<string, unknown>,
  context: string,
  options: {
    requireId?: boolean;
    requirePubkey?: boolean;
    strictHexId?: boolean;
    strictHexPubkey?: boolean;
  } = {}
): z.infer<TSchema> | null {
  const id = typeof value.id === "string" ? value.id.trim() : "";
  const pubkey = typeof value.pubkey === "string" ? value.pubkey.trim() : "";

  if (options.requireId && !id) {
    captureSchemaDrift(`${context}:missing_id`, [{ id }]);
    return null;
  }
  if (options.requirePubkey && !pubkey) {
    captureSchemaDrift(`${context}:missing_pubkey`, [{ pubkey }]);
    return null;
  }
  if (options.strictHexId && id && !isHex64Identity(id)) {
    captureSchemaDrift(`${context}:non_hex_id`, [{ id }]);
    return null;
  }
  if ((options.strictHexPubkey || options.requirePubkey) && pubkey && !isHex64Identity(pubkey)) {
    captureSchemaDrift(`${context}:non_hex_pubkey`, [{ pubkey }]);
    return null;
  }

  const parsed = softParseApiPayload(schema, value, context);
  const parsedRecord =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : value;
  const parsedId = typeof parsedRecord.id === "string" ? parsedRecord.id.trim() : "";
  const parsedPubkey = typeof parsedRecord.pubkey === "string" ? parsedRecord.pubkey.trim() : "";

  if (options.requireId && !parsedId) {
    captureSchemaDrift(`${context}:parsed_missing_id`, [{ id: parsedId }]);
    return null;
  }
  if (options.strictHexId && parsedId && !isHex64Identity(parsedId)) {
    captureSchemaDrift(`${context}:parsed_non_hex_id`, [{ id: parsedId }]);
    return null;
  }
  if (
    (options.strictHexPubkey || options.requirePubkey) &&
    parsedPubkey &&
    !isHex64Identity(parsedPubkey)
  ) {
    captureSchemaDrift(`${context}:parsed_non_hex_pubkey`, [{ pubkey: parsedPubkey }]);
    return null;
  }
  if (options.requirePubkey && !parsedPubkey) {
    captureSchemaDrift(`${context}:parsed_missing_pubkey`, [{ pubkey: parsedPubkey }]);
    return null;
  }

  return parsed;
}

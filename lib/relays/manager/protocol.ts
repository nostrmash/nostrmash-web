import { schnorr } from "@noble/curves/secp256k1.js";

import {
  signedEventSchema,
  type SignedEvent,
  type UnsignedEvent,
} from "@/lib/api/schemas/relay-manager";
import { secureSocketUrl } from "./identity";

export function eventPayload(event: UnsignedEvent) {
  return JSON.stringify([0, event.pubkey, event.created_at, event.kind, event.tags, event.content]);
}

export async function validateSignedEvent(value: unknown): Promise<SignedEvent | undefined> {
  const parsed = signedEventSchema.safeParse(value);
  if (!parsed.success) return;
  const event = parsed.data;
  const bytes = new TextEncoder().encode(eventPayload(event));
  if (bytes.byteLength > 64 * 1024) return;
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const id = Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const signature = bytesFromHex(event.sig);
  const publicKey = bytesFromHex(event.pubkey);
  if (!signature || !publicKey || event.id !== id || !schnorr.verify(signature, hash, publicKey)) {
    return;
  }
  return event;
}

function bytesFromHex(hex: string): Uint8Array | undefined {
  if (hex.length % 2 !== 0 || /[^0-9a-f]/i.test(hex)) return;
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

export function compareEvents(first: SignedEvent, second: SignedEvent): number {
  if (first.created_at !== second.created_at) return second.created_at - first.created_at;
  return first.id < second.id ? -1 : first.id > second.id ? 1 : 0;
}

function connect<T>(
  url: string,
  signal: AbortSignal,
  fallback: (outcome: "timeout" | "connection_failure" | "unknown") => T,
  onOpen: (socket: WebSocket) => void,
  onFrame: (
    frame: unknown[],
    finish: (result: T) => void,
    socket: WebSocket,
    signal: AbortSignal
  ) => void,
  timeout = 5_000
): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const endpoint = secureSocketUrl(url);
    let socket: WebSocket;
    try {
      if (!endpoint) throw new Error("Invalid destination");
      socket = new WebSocket(endpoint);
    } catch {
      resolve(fallback("connection_failure"));
      return;
    }
    const connection = new AbortController();
    let frames = 0;
    let bytes = 0;
    const cleanup = () => {
      clearTimeout(timer);
      connection.abort();
      signal.removeEventListener("abort", abort);
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      socket.close();
    };
    const finish = (result: T) => {
      cleanup();
      resolve(result);
    };
    const abort = () => {
      cleanup();
      reject(signal.reason);
    };
    const timer = setTimeout(() => finish(fallback("timeout")), timeout);
    signal.addEventListener("abort", abort, { once: true });
    socket.onopen = () => {
      try {
        onOpen(socket);
      } catch {
        finish(fallback("connection_failure"));
      }
    };
    socket.onerror = () => finish(fallback("connection_failure"));
    socket.onclose = () => finish(fallback("unknown"));
    socket.onmessage = (message: MessageEvent<unknown>) => {
      if (typeof message.data !== "string") return finish(fallback("unknown"));
      bytes += message.data.length;
      if (++frames > 155 || message.data.length > 64 * 1024 || bytes > 512 * 1024) {
        return finish(fallback("unknown"));
      }
      try {
        const frame: unknown = JSON.parse(message.data);
        if (Array.isArray(frame)) onFrame(frame, finish, socket, connection.signal);
      } catch {
        finish(fallback("unknown"));
      }
    };
  });
}

export type RelayAuthentication = (
  relay: string,
  challenge: string,
  signal: AbortSignal
) => Promise<SignedEvent>;

function relayAuth(url: string, authenticate?: RelayAuthentication) {
  let challenge: string | undefined;
  let required = false;
  let attempted = false;
  let authId: string | undefined;
  let verified = false;

  function start(socket: WebSocket, signal: AbortSignal, fail: (rejected?: boolean) => void) {
    if (!required || !challenge || attempted) return;
    if (!authenticate) return fail();
    attempted = true;
    void authenticate(url, challenge, signal)
      .then((event) => {
        signal.throwIfAborted();
        authId = event.id;
        socket.send(JSON.stringify(["AUTH", event]));
      })
      .catch(() => {
        if (!signal.aborted) fail(true);
      });
  }

  return {
    challenged: () => Boolean(challenge),
    handle(
      frame: unknown[],
      socket: WebSocket,
      signal: AbortSignal,
      retry: () => void,
      fail: (rejected?: boolean) => void
    ) {
      if (frame[0] === "AUTH") {
        if (typeof frame[1] !== "string" || !frame[1].length || frame[1].length > 1024) return true;
        if (attempted && frame[1] !== challenge && !verified) fail(true);
        if (!attempted) challenge = frame[1];
        start(socket, signal, fail);
        return true;
      }
      if (frame[0] === "OK" && authId && frame[1] === authId) {
        if (!verified) {
          if (frame[2] !== true) fail(true);
          else {
            verified = true;
            retry();
          }
        }
        return true;
      }
      return false;
    },
    require(socket: WebSocket, signal: AbortSignal, fail: (rejected?: boolean) => void) {
      if (attempted || !authenticate) return fail(attempted);
      required = true;
      start(socket, signal, fail);
    },
  };
}

type SourceFilter = {
  authors: string[];
  kinds: number[];
  ids?: string[];
  "#a"?: string[];
  "#e"?: string[];
  limit: number;
};
type SourceSample = { complete: boolean; events: unknown[] };

function matchesFilter(event: SignedEvent, filter: SourceFilter) {
  return (
    filter.authors.includes(event.pubkey) &&
    filter.kinds.includes(event.kind) &&
    (!filter.ids || filter.ids.includes(event.id)) &&
    (!filter["#a"] ||
      event.tags.some(([tag, value]) => tag === "a" && value && filter["#a"]?.includes(value))) &&
    (!filter["#e"] ||
      event.tags.some(([tag, value]) => tag === "e" && value && filter["#e"]?.includes(value)))
  );
}

export function readRelaySources(
  url: string,
  pubkey: string,
  kinds: number[],
  signal: AbortSignal,
  authenticate?: RelayAuthentication,
  indexedIds: string[] = []
) {
  const filters: SourceFilter[] = kinds.map((kind) => ({
    authors: [pubkey],
    kinds: [kind],
    limit: 4,
  }));
  if (indexedIds.length)
    filters.push({ authors: [pubkey], kinds, ids: indexedIds, limit: indexedIds.length });
  return readFilteredSources(url, filters, signal, authenticate);
}

export function readRelayDeletions(
  url: string,
  pubkey: string,
  coordinates: string[],
  ids: string[],
  signal: AbortSignal,
  authenticate?: RelayAuthentication
) {
  const filter = { authors: [pubkey], kinds: [5], limit: 32 };
  return readFilteredSources(
    url,
    [{ ...filter, "#a": coordinates }, ...(ids.length ? [{ ...filter, "#e": ids }] : [])],
    signal,
    authenticate
  );
}

async function readFilteredSources(
  url: string,
  filters: SourceFilter[],
  signal: AbortSignal,
  authenticate?: RelayAuthentication
): Promise<{ complete: boolean; events: SignedEvent[] }> {
  let id = "";
  const raw: unknown[] = [];
  const maximumEvents = filters.reduce((total, { limit }) => total + limit, 0);
  const auth = relayAuth(url, authenticate);
  const send = (socket: WebSocket) => {
    id = crypto.randomUUID();
    socket.send(JSON.stringify(["REQ", id, ...filters]));
  };
  const sample = await connect<SourceSample>(
    url,
    signal,
    () => ({ complete: false, events: raw }),
    send,
    (frame, finish, socket, connection) => {
      const fail = () => finish({ complete: false, events: raw });
      if (auth.handle(frame, socket, connection, () => send(socket), fail)) return;
      if (!id || frame[1] !== id) return;
      if (frame[0] === "EVENT") {
        if (raw.length >= maximumEvents) return fail();
        raw.push(frame[2]);
      }
      if (frame[0] === "EOSE" && frame.length === 2) finish({ complete: true, events: raw });
      if (frame[0] === "CLOSED") {
        if (typeof frame[2] === "string" && frame[2].startsWith("auth-required:")) {
          id = "";
          auth.require(socket, connection, fail);
        } else fail();
      }
    },
    authenticate ? 45_000 : 5_000
  );
  let complete = sample.complete;
  const events = new Map<string, SignedEvent>();
  const counts = filters.map(() => 0);
  const now = Math.floor(Date.now() / 1000);
  for (const rawEvent of sample.events) {
    signal.throwIfAborted();
    const event = await validateSignedEvent(rawEvent);
    const matches = event ? filters.map((filter) => matchesFilter(event, filter)) : [];
    if (!matches.some(Boolean) || !event) {
      // A filter-ignoring relay cannot establish absence from its EOSE.
      complete = false;
      continue;
    }
    if (event.created_at > now) {
      throw new Error(
        "A relay returned a future-dated configuration event. Try again after checking your clock."
      );
    }
    if (events.has(event.id)) continue;
    events.set(event.id, event);
    for (const [index, matchesFilter] of matches.entries()) {
      // An exact-ID filter is exhaustive when all its requested IDs are returned.
      const filter = filters[index]!;
      if (!matchesFilter || filter.ids) continue;
      counts[index] = (counts[index] ?? 0) + 1;
      if (counts[index]! >= filter.limit) complete = false;
    }
  }
  signal.throwIfAborted();
  return { complete, events: [...events.values()] };
}

export const publicationOutcomes = [
  "accepted",
  "rejected",
  "authentication_required",
  "authentication_rejected",
  "access_restricted",
  "timeout",
  "connection_failure",
  "unknown",
  "not_sent",
] as const;
export type PublicationOutcome = (typeof publicationOutcomes)[number];
export type PublicationReceipt = {
  url: string;
  outcome: PublicationOutcome;
  transmitted?: boolean;
  reason?: string;
};

export function wasTransmitted({ outcome, transmitted }: PublicationReceipt) {
  return transmitted ?? outcome !== "not_sent";
}

export function publishToRelay(
  event: SignedEvent,
  url: string,
  signal: AbortSignal,
  authenticate?: RelayAuthentication,
  authorizeSend?: () => void
) {
  const auth = relayAuth(url, authenticate);
  let transmitted = false;
  let authReason: string | undefined;
  const send = (socket: WebSocket) => {
    authorizeSend?.();
    socket.send(JSON.stringify(["EVENT", event]));
    transmitted = true;
  };
  return connect<PublicationReceipt>(
    url,
    signal,
    (outcome) => ({
      url,
      outcome: outcome === "timeout" && auth.challenged() ? "authentication_required" : outcome,
      transmitted,
    }),
    send,
    (frame, finish, socket, connection) => {
      const fail = (rejected = false) =>
        finish({
          url,
          outcome: rejected ? "authentication_rejected" : "authentication_required",
          transmitted,
          reason: authReason,
        });
      if (auth.handle(frame, socket, connection, () => send(socket), fail)) return;
      if (frame[0] !== "OK" || frame[1] !== event.id || typeof frame[2] !== "boolean") return;
      const reason =
        typeof frame[3] === "string"
          ? frame[3]
              .replace(/[\p{Cc}\p{Cf}]/gu, " ")
              .trim()
              .slice(0, 256)
          : "";
      const message = reason.toLowerCase();
      if (!frame[2] && message.startsWith("auth-required:")) {
        authReason = reason;
        auth.require(socket, connection, fail);
        return;
      }
      finish({
        url,
        transmitted,
        ...(!frame[2] && reason ? { reason } : {}),
        outcome: frame[2]
          ? "accepted"
          : /^(payment-required|restricted):/.test(message)
            ? "access_restricted"
            : "rejected",
      });
    },
    authenticate ? 45_000 : 5_000
  );
}

export async function retrieveRelayEvent(
  url: string,
  pubkey: string,
  kind: number,
  eventId: string,
  signal: AbortSignal
) {
  const subscription = crypto.randomUUID();
  const raw = await connect<unknown>(
    url,
    signal,
    () => undefined,
    (socket) =>
      socket.send(
        JSON.stringify([
          "REQ",
          subscription,
          { ids: [eventId], authors: [pubkey], kinds: [kind], limit: 1 },
        ])
      ),
    (message, finish) => {
      if (message[1] !== subscription) return;
      if (message[0] === "EVENT") finish(message[2]);
      if (message[0] === "EOSE" || message[0] === "CLOSED") finish(undefined);
    }
  );
  const event = await validateSignedEvent(raw);
  signal.throwIfAborted();
  return event?.id === eventId && event.pubkey === pubkey && event.kind === kind
    ? event
    : undefined;
}

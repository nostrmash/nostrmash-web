import { schnorr } from "@noble/curves/secp256k1";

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
  if (event.id !== id || !schnorr.verify(event.sig, hash, event.pubkey)) return;
  return event;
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

  function start(socket: WebSocket, signal: AbortSignal, fail: () => void) {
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
        if (!signal.aborted) fail();
      });
  }

  return {
    challenged: () => Boolean(challenge),
    handle(
      frame: unknown[],
      socket: WebSocket,
      signal: AbortSignal,
      retry: () => void,
      fail: () => void
    ) {
      if (frame[0] === "AUTH") {
        if (typeof frame[1] !== "string" || !frame[1].length || frame[1].length > 1024) return true;
        if (attempted && frame[1] !== challenge && !verified) fail();
        if (!attempted) challenge = frame[1];
        start(socket, signal, fail);
        return true;
      }
      if (frame[0] === "OK" && authId && frame[1] === authId) {
        if (!verified) {
          if (frame[2] !== true) fail();
          else {
            verified = true;
            retry();
          }
        }
        return true;
      }
      return false;
    },
    require(socket: WebSocket, signal: AbortSignal, fail: () => void) {
      if (attempted || !authenticate) return fail();
      required = true;
      start(socket, signal, fail);
    },
  };
}

const sourceLimit = 4;
const deletionLimit = 80;
type SourceSample = { complete: boolean; events: unknown[] };

export async function readRelaySources(
  url: string,
  pubkey: string,
  kinds: number[],
  signal: AbortSignal,
  authenticate?: RelayAuthentication
): Promise<{ complete: boolean; events: SignedEvent[] }> {
  let id = "";
  const allowed = new Set([5, ...kinds]);
  const raw: unknown[] = [];
  const auth = relayAuth(url, authenticate);
  const send = (socket: WebSocket) => {
    id = crypto.randomUUID();
    socket.send(
      JSON.stringify([
        "REQ",
        id,
        ...kinds.map((kind) => ({ authors: [pubkey], kinds: [kind], limit: sourceLimit })),
        { authors: [pubkey], kinds: [5], limit: deletionLimit },
      ])
    );
  };
  const sample = await connect<SourceSample>(
    url,
    signal,
    () => ({ complete: false, events: raw }),
    send,
    (frame, finish, socket, connection) => {
      const fail = () => finish({ complete: false, events: raw });
      if (auth.handle(frame, socket, connection, () => send(socket), fail)) return;
      if (frame[0] === "EVENT" && frame[1] === id) raw.push(frame[2]);
      if (frame[0] === "EOSE" && frame[1] === id && frame.length === 2) {
        finish({ complete: true, events: raw });
      }
      if (frame[0] === "CLOSED" && frame[1] === id) {
        if (typeof frame[2] === "string" && frame[2].startsWith("auth-required:")) {
          id = "";
          auth.require(socket, connection, fail);
        } else fail();
      }
    },
    authenticate ? 45_000 : 5_000
  );
  let complete = sample.complete;
  const events: SignedEvent[] = [];
  const seen = new Map<number, Set<string>>();
  const now = Math.floor(Date.now() / 1000);
  for (const rawEvent of sample.events) {
    const event = await validateSignedEvent(rawEvent);
    if (!event || event.pubkey !== pubkey || !allowed.has(event.kind) || event.created_at > now) {
      complete = false;
      if (event?.pubkey === pubkey && allowed.has(event.kind) && event.created_at > now) {
        throw new Error(
          "A relay returned a future-dated configuration event. Try again after checking your clock."
        );
      }
      continue;
    }
    const ids = seen.get(event.kind) ?? new Set<string>();
    if (ids.has(event.id)) continue;
    ids.add(event.id);
    seen.set(event.kind, ids);
    if (ids.size >= (event.kind === 5 ? deletionLimit : sourceLimit)) complete = false;
    events.push(event);
  }
  signal.throwIfAborted();
  return { complete, events };
}

export const publicationOutcomes = [
  "accepted",
  "rejected",
  "authentication_required",
  "access_restricted",
  "timeout",
  "connection_failure",
  "unknown",
  "not_sent",
] as const;
export type PublicationOutcome = (typeof publicationOutcomes)[number];
export type PublicationReceipt = { url: string; outcome: PublicationOutcome };

export function publishToRelay(
  event: SignedEvent,
  url: string,
  signal: AbortSignal,
  authenticate?: RelayAuthentication
) {
  const auth = relayAuth(url, authenticate);
  const send = (socket: WebSocket) => socket.send(JSON.stringify(["EVENT", event]));
  return connect<PublicationReceipt>(
    url,
    signal,
    (outcome) => ({
      url,
      outcome: outcome === "timeout" && auth.challenged() ? "authentication_required" : outcome,
    }),
    send,
    (frame, finish, socket, connection) => {
      const fail = () => finish({ url, outcome: "authentication_required" });
      if (auth.handle(frame, socket, connection, () => send(socket), fail)) return;
      if (frame[0] !== "OK" || frame[1] !== event.id || typeof frame[2] !== "boolean") return;
      const message = typeof frame[3] === "string" ? frame[3].toLowerCase() : "";
      if (!frame[2] && message.startsWith("auth-required:")) {
        auth.require(socket, connection, fail);
        return;
      }
      finish({
        url,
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

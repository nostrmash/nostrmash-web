import { BunkerSigner } from "nostr-tools/nip46";
import { SimplePool } from "nostr-tools/pool";
import { generateSecretKey } from "nostr-tools/pure";

import { pubkeySchema } from "@/lib/api/schemas/relay-manager";
import { secureSocketUrl } from "@/lib/relays/manager/identity";
import type { SignerConnection } from "./browser-signer";

export function remoteSignerAddress(value: string) {
  const address = value.trim();
  const url = address.length <= 8_192 && URL.canParse(address) ? new URL(address) : undefined;
  if (
    !url ||
    url.protocol !== "bunker:" ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    (url.pathname !== "" && url.pathname !== "/") ||
    !pubkeySchema.safeParse(url.hostname).success
  )
    return;
  const candidates = url.searchParams.getAll("relay");
  const relays = candidates.map(secureSocketUrl);
  if (!relays.length || relays.length > 4 || relays.some((relay) => !relay)) return;
  return {
    pubkey: url.hostname,
    relays: [...new Set(relays.filter((relay): relay is string => Boolean(relay)))],
    secret: url.searchParams.get("secret"),
  };
}

export async function connectRemoteSigner(
  address: string,
  signal: AbortSignal,
  showAuthorization: (url: string) => void
): Promise<SignerConnection> {
  const pointer = remoteSignerAddress(address);
  if (!pointer) throw new Error("Paste a valid bunker:// link from your signer app.");
  signal.throwIfAborted();
  const pool = new SimplePool();
  const key = generateSecretKey();
  let remote: BunkerSigner | undefined;
  let connected = true;
  const close = () => {
    if (!connected) return;
    connected = false;
    pointer.secret = null;
    key.fill(0);
    void remote?.close();
    pool.destroy();
  };
  signal.addEventListener("abort", close, { once: true });
  try {
    const signer = BunkerSigner.fromBunker(key, pointer, {
      pool,
      timeout: 30_000,
      authTimeout: 120_000,
      onauth: (value) => {
        if (!URL.canParse(value)) return;
        const url = new URL(value);
        if (url.protocol === "https:" && !url.username && !url.password)
          showAuthorization(url.href);
      },
    });
    remote = signer;
    await signer.connect({ name: "NostrMash Relay Manager" });
    pointer.secret = null;
    signal.throwIfAborted();
    return {
      signer: {
        getPublicKey: () => signer.sendRequest("get_public_key", []),
        signEvent: (event) => signer.signEvent(event),
      },
      isConnected: () => connected,
      close,
    };
  } catch (error) {
    close();
    throw error;
  } finally {
    signal.removeEventListener("abort", close);
  }
}

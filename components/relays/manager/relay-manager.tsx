"use client";

import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { Input } from "@/components/ui/input";
import { relayManagerApi } from "@/lib/api/endpoints/relay-manager";
import { browserSignerConnection, type SignerConnection } from "@/lib/nostr/browser-signer";
import {
  accountKey,
  normalizeRelayEndpoint,
  relayManagerHref,
} from "@/lib/relays/manager/identity";

import { AccountWorkspace } from "./relay-account-workspace";
import { RoleRankings } from "./relay-candidates";
import { useRelayData } from "./use-relay-data";
import type { ConnectedSigner } from "./use-relay-workflow";

const panel = "min-w-0 rounded-2xl border border-edge bg-surface/55 p-4 sm:p-6";
const title = "nm-title text-ink";
type SignerAttempt = { controller: AbortController; connection?: SignerConnection };

export function ManagerSkeleton({ label = "Loading relay configuration…" }: { label?: string }) {
  return (
    <div role="status" className="border-edge space-y-3 rounded-2xl border p-5">
      <p className="text-ink-muted text-sm">{label}</p>
      <div
        aria-hidden="true"
        className="bg-surface-raised h-3 w-2/3 rounded-md motion-safe:animate-pulse"
      />
      <div
        aria-hidden="true"
        className="bg-surface-raised h-3 w-1/2 rounded-md motion-safe:animate-pulse"
      />
    </div>
  );
}

function AccountLookup({ pubkey, select }: { pubkey?: string; select: (pubkey?: string) => void }) {
  const [input, setInput] = useState("");
  const [error, setError] = useState("");
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const key = accountKey(input);
    if (!key) {
      setError("Enter a valid npub, nprofile or 64-character public key.");
      return;
    }
    setError("");
    setInput("");
    select(key);
  }
  return (
    <form className="min-w-0 space-y-2" onSubmit={submit}>
      <label className="text-ink-soft block text-sm font-medium" htmlFor="relay-account">
        {pubkey ? "Inspect another account" : "Inspect an account"}
      </label>
      <div className="flex flex-wrap items-stretch gap-2 sm:flex-nowrap">
        <Input
          id="relay-account"
          value={input}
          onChange={(event) => setInput(event.target.value)}
          maxLength={2048}
          placeholder="npub, nprofile or public key"
          spellCheck={false}
          autoCapitalize="none"
          autoComplete="off"
          aria-invalid={Boolean(error)}
          aria-describedby={error ? "relay-account-error" : undefined}
        />
        <Button type="submit">Inspect account</Button>
      </div>
      {error ? (
        <p id="relay-account-error" role="alert" className="text-ink-soft text-sm">
          {error}
        </p>
      ) : null}
    </form>
  );
}

function RemoteSigner({
  connect,
  cancel,
  busy,
}: {
  connect: (address: string) => void;
  cancel: () => void;
  busy: boolean;
}) {
  return (
    <Disclosure title="Use a mobile or remote signer">
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const address = new FormData(form).get("address");
          form.reset();
          if (typeof address === "string") connect(address);
        }}
      >
        <p className="text-ink-muted text-sm">
          Get a connection link from your signer app and paste it here.
        </p>
        <label className="block space-y-1 text-sm">
          <span>Remote signer link</span>
          <Input
            name="address"
            type="password"
            className="max-sm:text-base"
            enterKeyHint="go"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="bunker://…"
            maxLength={8192}
            required
            disabled={busy}
          />
        </label>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" className="scroll-mt-24" disabled={busy}>
            Connect remote signer
          </Button>
          {busy ? (
            <Button type="button" size="sm" variant="secondary" onClick={cancel}>
              Cancel connection
            </Button>
          ) : null}
        </div>
      </form>
    </Disclosure>
  );
}

export function RelayManager() {
  const query = useSearchParams();
  const rawAccount = query.get("viewer");
  const pubkey = rawAccount ? accountKey(rawAccount) : undefined;
  const rawRelay = query.get("relay");
  const relay = rawRelay ? normalizeRelayEndpoint(rawRelay) : undefined;
  const [signer, setSigner] = useState<ConnectedSigner>();
  const [signerBusy, setSignerBusy] = useState(false);
  const [signerError, setSignerError] = useState("");
  const [authorizationUrl, setAuthorizationUrl] = useState<string>();
  const [roleRevision, setRoleRevision] = useState(0);
  const [rankingsOpened, setRankingsOpened] = useState(false);
  const roles = useRelayData(
    pubkey || rankingsOpened ? relayManagerApi.roles : undefined,
    roleRevision
  );
  const workRef = useRef<AbortController>(undefined);
  const authorizationLink = useRef<HTMLAnchorElement>(null);
  const lookup = useRef<SignerAttempt>(undefined);
  const connected = useRef<ConnectedSigner>(undefined);

  useEffect(() => {
    const abort = () => workRef.current?.abort();
    window.addEventListener("popstate", abort);
    return () => window.removeEventListener("popstate", abort);
  }, []);
  useEffect(
    () => () => {
      const pending = lookup.current;
      const active = connected.current;
      lookup.current = undefined;
      connected.current = undefined;
      pending?.controller.abort();
      pending?.connection?.close();
      active?.close();
    },
    []
  );
  useEffect(() => {
    if (authorizationUrl) authorizationLink.current?.focus();
  }, [authorizationUrl]);

  function select(key?: string) {
    if (key === pubkey && rawAccount === (key ?? null)) return;
    workRef.current?.abort();
    if (lookup.current) cancelConnection();
    window.history.pushState(null, "", relayManagerHref(key, relay));
  }

  async function openSigner(address?: string) {
    if (lookup.current) return;
    setSignerError("");
    setAuthorizationUrl(undefined);
    const attempt: SignerAttempt = { controller: new AbortController() };
    lookup.current = attempt;
    setSignerBusy(true);
    try {
      if (address) {
        const { connectRemoteSigner, remoteSignerAddress } =
          await import("@/lib/nostr/relay-manager-remote-signer");
        if (!remoteSignerAddress(address)) {
          setSignerError("Paste a valid bunker:// link from your signer app.");
          return;
        }
        attempt.connection = await connectRemoteSigner(
          address,
          attempt.controller.signal,
          (url) => {
            if (
              lookup.current === attempt ||
              (attempt.connection && connected.current?.close === attempt.connection.close)
            )
              setAuthorizationUrl(url);
          }
        );
      } else {
        attempt.connection = browserSignerConnection();
        if (!attempt.connection) {
          setSignerError(
            "No browser signer was found. Use a mobile or remote signer, or inspect a public account."
          );
          return;
        }
      }
      const key = await attempt.connection.signer.getPublicKey();
      if (lookup.current !== attempt) return;
      if (!attempt.connection.isConnected() || !/^[0-9a-f]{64}$/i.test(key)) {
        throw new Error("Invalid public key");
      }
      workRef.current?.abort();
      const current = key.toLowerCase();
      connected.current?.close();
      connected.current = { ...attempt.connection, pubkey: current };
      setSigner(connected.current);
      if (!new URL(window.location.href).searchParams.get("viewer")) {
        window.history.pushState(null, "", relayManagerHref(current, relay));
      }
    } catch {
      if (lookup.current === attempt)
        setSignerError(
          "The signer did not return a public key. Check your signer app and try again."
        );
    } finally {
      if (connected.current?.close !== attempt.connection?.close) attempt.connection?.close();
      if (lookup.current === attempt) {
        lookup.current = undefined;
        setSignerBusy(false);
        setAuthorizationUrl(undefined);
      }
    }
  }

  const connect = () => void openSigner();

  function cancelConnection() {
    lookup.current?.controller.abort();
    lookup.current?.connection?.close();
    lookup.current = undefined;
    setSignerBusy(false);
    setAuthorizationUrl(undefined);
  }

  function disconnect() {
    cancelConnection();
    workRef.current?.abort();
    connected.current?.close();
    connected.current = undefined;
    setSignerError("");
    setSigner(undefined);
  }

  function signerLost() {
    workRef.current?.abort();
    connected.current?.close();
    connected.current = undefined;
    setAuthorizationUrl(undefined);
    setSigner(undefined);
    setSignerError(
      "The signer disconnected or switched accounts. Connect it again to manage this configuration."
    );
  }

  const owner = pubkey && signer?.pubkey === pubkey ? signer : undefined;
  const remoteSigner = (
    <>
      {!signer ? (
        <RemoteSigner
          connect={(address) => void openSigner(address)}
          cancel={cancelConnection}
          busy={signerBusy}
        />
      ) : null}
      {authorizationUrl ? (
        <p role="status" className="text-ink-soft text-sm">
          Your signer requested confirmation.{" "}
          <a
            className="text-link underline"
            ref={authorizationLink}
            href={authorizationUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => setAuthorizationUrl(undefined)}
          >
            Open {new URL(authorizationUrl).host}
          </a>
        </p>
      ) : null}
    </>
  );
  return (
    <div className="mx-auto max-w-[48rem] space-y-4 pb-8">
      {pubkey ? (
        <AccountWorkspace
          key={pubkey}
          pubkey={pubkey}
          owner={owner}
          roles={roles.data?.roles ?? []}
          rolesError={roles.error}
          retryRoles={() => setRoleRevision((value) => value + 1)}
          workRef={workRef}
          onSignerLost={signerLost}
          connectSigner={connect}
          remoteSigner={remoteSigner}
          signerBusy={signerBusy}
          connectedPubkey={signer?.pubkey}
          disconnectSigner={disconnect}
          signerError={signerError}
          inspectSigner={signer ? () => select(signer.pubkey) : undefined}
          relay={relay}
          accountControls={
            <Disclosure title="Switch account">
              <AccountLookup key={pubkey} pubkey={pubkey} select={select} />
              <Button variant="ghost" size="sm" onClick={() => select()}>
                Clear account
              </Button>
            </Disclosure>
          }
        />
      ) : (
        <>
          <section className={`${panel} space-y-5`}>
            <div className="space-y-2">
              <h2 className={title}>Check your relay setup</h2>
              <p className="text-ink-muted text-sm leading-relaxed">
                See where your Nostr apps look for posts, private messages, and search results.
              </p>
            </div>
            <Button disabled={signerBusy} onClick={signer ? () => select(signer.pubkey) : connect}>
              {signer ? "Inspect signer account" : signerBusy ? "Connecting…" : "Connect a signer"}
            </Button>
            {remoteSigner}
            <Disclosure title="Inspect a public account">
              <AccountLookup pubkey={pubkey} select={select} />
            </Disclosure>
            {signerError || rawAccount ? (
              <p role="alert" className="text-ink-muted text-sm">
                {signerError || "The shared link does not contain a valid public account key."}
              </p>
            ) : null}
          </section>
          <Disclosure title="Explore relay rankings" onOpen={() => setRankingsOpened(true)}>
            {roles.error ? (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => setRoleRevision((value) => value + 1)}
              >
                Retry role catalog
              </Button>
            ) : (
              rankingsOpened && <RoleRankings roles={roles.data?.roles ?? []} relay={relay} />
            )}
          </Disclosure>
        </>
      )}
    </div>
  );
}

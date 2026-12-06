import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchRelayOrigin } from "./relay-origin";

const context = vi.hoisted(() => vi.fn());
vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: context }));
afterEach(() => vi.unstubAllGlobals());

describe("Relay Manager origin", () => {
  const url = "https://api.nostrmash.com/api/v1/relays/optimize?preset=balanced";

  it("uses the service binding and preserves the query, body and request headers", async () => {
    const publicFetch = vi.fn();
    vi.stubGlobal("fetch", publicFetch);
    const originFetch = vi.fn(async (request: Request) => {
      expect(request.url).toBe(
        "http://relay-manager.internal:8080/api/v1/relays/optimize?preset=balanced"
      );
      expect(request.method).toBe("POST");
      expect(request.redirect).toBe("manual");
      expect(request.headers.get("X-Request-Id")).toBe("example");
      expect(await request.text()).toBe("{}");
      return Response.json({ ok: true });
    });
    context.mockReturnValue({ env: { RELAY_MANAGER_ORIGIN: { fetch: originFetch } } });
    const result = await fetchRelayOrigin(url, {
      method: "POST",
      redirect: "manual",
      body: "{}",
      headers: { "X-Request-Id": "example" },
    });
    expect(result.ok).toBe(true);
    expect(publicFetch).not.toHaveBeenCalled();
  });

  it("propagates a private origin failure without replaying the request publicly", async () => {
    const publicFetch = vi.fn();
    vi.stubGlobal("fetch", publicFetch);
    context.mockReturnValue({
      env: {
        RELAY_MANAGER_ORIGIN: { fetch: vi.fn().mockRejectedValue(new Error("disconnected")) },
      },
    });
    await expect(fetchRelayOrigin(url, {})).rejects.toThrow("disconnected");
    expect(publicFetch).not.toHaveBeenCalled();
  });

  it("uses the configured API in an unbound preview or a Node process", async () => {
    const publicFetch = vi.fn().mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal("fetch", publicFetch);
    context.mockReturnValueOnce({ env: {} }).mockImplementationOnce(() => {
      throw new Error("outside Workers");
    });
    await fetchRelayOrigin(url, {});
    await fetchRelayOrigin(url, {});
    expect(publicFetch).toHaveBeenCalledTimes(2);
    expect(publicFetch).toHaveBeenCalledWith(url, {});
  });
});

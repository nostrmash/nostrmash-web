import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { nodePublicFetch } from "./public-https-node";

const fixture = vi.hoisted(() => ({ v4: vi.fn(), v6: vi.fn(), get: vi.fn() }));
vi.mock("node:dns/promises", () => ({
  Resolver: class {
    resolve4 = fixture.v4;
    resolve6 = fixture.v6;
    cancel() {}
  },
}));
vi.mock("node:https", () => ({ get: fixture.get }));
afterEach(() => vi.resetAllMocks());

it("connects only to the validated answer and retains the TLS hostname", async () => {
  fixture.v4.mockResolvedValue(["1.1.1.1"]);
  fixture.v6.mockResolvedValue([]);
  fixture.get.mockImplementation((url, options, respond) => {
    expect(url.hostname).toBe("media.example");
    expect(options.agent).toBe(false);
    options.lookup("media.example", {}, (error: unknown, address: string, family: number) => {
      expect(error).toBeNull();
      expect(address).toBe("1.1.1.1");
      expect(family).toBe(4);
    });
    respond({ statusCode: 204, headers: {}, resume: vi.fn() });
    return new EventEmitter();
  });
  const result = await nodePublicFetch(new URL("https://media.example/picture"), {});
  expect(result.status).toBe(204);
  expect(fixture.v4).toHaveBeenCalledOnce();
});
it("fails closed on a mixed DNS answer and resolution failure", async () => {
  fixture.v4.mockResolvedValue(["1.1.1.1"]);
  fixture.v6.mockResolvedValue(["::1"]);
  await expect(nodePublicFetch(new URL("https://media.example"), {})).rejects.toThrow(
    "private_host"
  );
  fixture.v6.mockRejectedValue(new Error("resolver unavailable"));
  await expect(nodePublicFetch(new URL("https://media.example"), {})).rejects.toThrow();
  expect(fixture.get).not.toHaveBeenCalled();
});

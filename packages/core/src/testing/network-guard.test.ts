import { createServer } from "node:http";
import net from "node:net";
import { beforeAll, describe, expect, it } from "vitest";
import { runAgent } from "../framework.js";
import { createModelHttpFetch } from "../model-http-fetch.js";
import { isTestFetch } from "../test-fetch-mark.js";
import { createVertexGeminiStreamingProvider } from "../vertex-gemini-stream.js";
import { NetworkBlockedError, installNetworkGuard, isLoopbackHost, networkGuardInstalled } from "./network-guard.js";

// The guard cannot be uninstalled, so this file installs it once and every test after that runs behind
// it. Vitest runs each test file in its own process, so no other file sees it.

describe("isLoopbackHost", () => {
  it("is true for localhost, 127.x.x.x, ::1 and a missing host, and false otherwise", () => {
    for (const host of ["localhost", "LOCALHOST", "127.0.0.1", "127.8.9.10", "::1", "[::1]", "", undefined]) expect(isLoopbackHost(host), String(host)).toBe(true);
    for (const host of ["example.com", "128.0.0.1", "127.0.0.1.example.com", "10.0.0.1", "::2"]) expect(isLoopbackHost(host), host).toBe(false);
  });
});

describe("installNetworkGuard", () => {
  let allowedFetches = 0;
  beforeAll(() => {
    // Install the stand-in BEFORE the irreversible guard captures its transport. All other
    // requests still reach Node's fetch, so loopback and socket-blocking tests remain real.
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === "http://allowed.example.test/") {
        allowedFetches++;
        return new Response("allowlisted fixture", { status: 200 });
      }
      return realFetch(input, init);
    };
  });

  it("is not installed until called, then is idempotent", () => {
    expect(networkGuardInstalled()).toBe(false);
    const before = globalThis.fetch;
    installNetworkGuard();
    expect(networkGuardInstalled()).toBe(true);
    const guarded = globalThis.fetch;
    expect(guarded).not.toBe(before);
    installNetworkGuard();
    expect(globalThis.fetch).toBe(guarded);
  });

  it("rejects fetch to any host that is not loopback, naming the request", async () => {
    installNetworkGuard();
    await expect(fetch("https://api.openai.com/v1/responses", { method: "POST" })).rejects.toBeInstanceOf(NetworkBlockedError);
    await expect(fetch("http://example.com/")).rejects.toThrow(
      "Network access is blocked in this process (installNetworkGuard), so GET http://example.com/ was blocked. " +
        "Serve the vendor's responses with withReplay() from @omega/core/testing, or run a local server on loopback."
    );
  });

  it("stops a real vendor provider before the request leaves the machine", async () => {
    installNetworkGuard();
    await expect(runAgent({ name: "M", instructions: "x", model: "openai:gpt-4o-mini", tools: [] }, "hi")).rejects.toThrow(
      /so POST https:\/\/api\.openai\.com\/v1\/responses was blocked/
    );
  });

  it("lets through a host named in allowHosts, and only that host", async () => {
    installNetworkGuard({ allowHosts: ["Allowed.example.test"] });
    // The real guard must pass this call to the offline fixture without DNS or a socket.
    const allowed = await fetch("http://allowed.example.test/");
    expect(allowed.status).toBe(200);
    expect(await allowed.text()).toBe("allowlisted fixture");
    expect(allowedFetches).toBe(1);
    await expect(fetch("http://other.example.test/")).rejects.toBeInstanceOf(NetworkBlockedError);
    expect(() => net.connect({ host: "other.example.test", port: 443 })).toThrow(NetworkBlockedError);
  });

  it("blocks raw sockets to other hosts and lets loopback through", async () => {
    installNetworkGuard();
    expect(() => net.connect({ host: "example.com", port: 443 })).toThrow(NetworkBlockedError);
    expect(() => net.connect(80, "93.184.215.14")).toThrow(NetworkBlockedError);
    const server = createServer((_req, res) => res.end("local"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as net.AddressInfo;
      expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("local");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // Omega's model transport (model-http-fetch.ts) dispatches to undici's global dispatcher, not through fetch. The
  // guard's net.Socket#connect patch is what keeps it offline: undici's connector opens its sockets with it.
  it("blocks Omega's model transport, which does not go through fetch", async () => {
    installNetworkGuard();
    // The connect patch throws in undici's connector; the transport rejects as fetch does, with the guard's error as cause.
    const send = (url: string) => createModelHttpFetch()(url, { method: "POST", body: "{}" }).then(() => undefined, (error: unknown) => error);
    const vertex = await send("https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/google/models/m:generateContent");
    expect(vertex).toBeInstanceOf(TypeError);
    expect((vertex as TypeError).message).toBe("fetch failed");
    expect((vertex as TypeError).cause).toEqual(
      new NetworkBlockedError(
        "Network access is blocked in this process (installNetworkGuard), so a socket connection to aiplatform.googleapis.com:443 was blocked. " +
          "Serve the vendor's responses with withReplay() from @omega/core/testing, or run a local server on loopback."
      )
    );
    const plain = (await send("http://example.com/")) as TypeError;
    expect(plain.cause).toBeInstanceOf(NetworkBlockedError);
    expect((plain.cause as Error).message).toContain("so a socket connection to example.com:80 was blocked");
  });

  it("marks its fetch as a test's stand-in, so a Vertex provider built behind it calls the guarded fetch and is blocked there", async () => {
    installNetworkGuard();
    expect(isTestFetch(globalThis.fetch)).toBe(true);
    const provider = createVertexGeminiStreamingProvider({ project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok" });
    const failure = await provider.generate({ messages: [{ role: "user", content: "hi" }] } as never).catch((error: unknown) => error);
    expect(errorChain(failure).map((error) => error.message).join(" <- ")).toMatch(
      /so POST https:\/\/aiplatform\.googleapis\.com\/v1\/projects\/p\/locations\/global\/publishers\/google\/models\/gemini-3\.5-flash:generateContent was blocked/
    );
  });

  it("keeps a Vertex provider offline when an unmarked wrapper sits on top of the guard: the provider's own transport is blocked at the socket", async () => {
    installNetworkGuard();
    const guarded = globalThis.fetch;
    let wrapperCalls = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      wrapperCalls += 1;
      return guarded(input, init);
    }) as typeof fetch;
    let failure: unknown;
    try {
      const provider = createVertexGeminiStreamingProvider({ project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok" });
      failure = await provider.generate({ messages: [{ role: "user", content: "hi" }] } as never).catch((error: unknown) => error);
    } finally {
      globalThis.fetch = guarded;
    }
    expect(wrapperCalls).toBe(0);
    expect(errorChain(failure).map((error) => error.message).join(" <- ")).toContain("a socket connection to aiplatform.googleapis.com:443 was blocked");
  });
});

/** `error`, its `cause`, the cause's `cause`, and so on. */
function errorChain(error: unknown): Error[] {
  const chain: Error[] = [];
  for (let current = error; current instanceof Error; current = current.cause) chain.push(current);
  return chain;
}

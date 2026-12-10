import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { inspect } from "node:util";
import { chromium, type BrowserContext, type Page } from "playwright";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createOmegaPlaywrightBrowserToolsProvider, type OmegaBrowserToolsProviderOptions } from "./index.js";

// Deterministic CDP fixtures only: no browser, proxy, or remote endpoint is contacted.
const credentials = { username: "user-test", password: "pass-test" };
const endpoint = "http://127.0.0.1:9222";
const policy = { origins: ["https://allowed.example"] };

class FakeSession extends EventEmitter {
  send = vi.fn(async (_method: string, _params?: unknown): Promise<unknown> => ({}));
  detach = vi.fn(async () => undefined);
}

function fixture(options: OmegaBrowserToolsProviderOptions = {}, attached = true) {
  const provider = createOmegaPlaywrightBrowserToolsProvider({ cdpEndpoint: endpoint, ...options });
  const session = new FakeSession();
  const page = {} as Page;
  const context = { newCDPSession: vi.fn(async () => session) } as unknown as BrowserContext;
  const internal = provider as unknown as {
    connectedOverCdp: boolean;
    holdCdpEndpointScope(): Promise<() => void>;
    connectCdpEndpoint(endpoint: string, policy: undefined): Promise<unknown>;
    originPolicyProxyCredentials: typeof credentials | undefined;
    originPolicyProxy: { server: string } | undefined;
    ensureCdpOriginBoundary(context: BrowserContext, page: Page, policy: unknown, sessionId: undefined, key: string): Promise<void>;
  };
  internal.connectedOverCdp = attached;
  return { provider, session, context, internal, install: () => internal.ensureCdpOriginBoundary(context, page, policy, undefined, "fixture") };
}

const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
function challenge(session: FakeSession, source: string, origin = "http://fixture-proxy.example:3128") {
  session.emit("Fetch.authRequired", {
    requestId: "fixture-request",
    request: { url: "https://allowed.example/page" },
    authChallenge: { source, origin }
  });
}
const replies = (session: FakeSession) => session.send.mock.calls
  .filter(([method]) => method === "Fetch.continueWithAuth").map(([, params]) => params);

// This intersection lets the RED commit execute against the old public option type.
const proxyOptions: OmegaBrowserToolsProviderOptions & { cdpProxyCredentials: typeof credentials } = {
  cdpProxyCredentials: credentials,
  allowedOrigins: policy.origins
};

const fromPlaywright = createRequire(createRequire(import.meta.url).resolve("playwright/package.json"));
const { debug } = fromPlaywright("playwright-core/lib/utilsBundle") as {
  debug: { namespaces?: string; enable(namespaces: string): void };
};
const originalNamespaces = debug.namespaces;
const originalDebugEnv = process.env.DEBUG;

afterEach(() => {
  debug.enable(originalNamespaces ?? "");
  if (originalDebugEnv === undefined) delete process.env.DEBUG;
  else process.env.DEBUG = originalDebugEnv;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("cdpProxyCredentials diagnostic guards", () => {
  it.each(["DEBUG", "DEBUG_FILE", "PWDEBUG"])("refuses construction with %s enabled without exposing credentials", (key) => {
    vi.stubEnv(key, "fixture-diagnostics");
    expect(() => fixture(proxyOptions)).toThrow(/OMEGA_BROWSER_ATTACH_ONLY/u);
    try { fixture(proxyOptions); } catch (error) {
      expect(String(error)).not.toContain(credentials.username);
      expect(String(error)).not.toContain(credentials.password);
    }
    expect(() => fixture()).not.toThrow();
  });

  it("refuses programmatically enabled Playwright diagnostics after DEBUG is removed", () => {
    debug.enable("pw:protocol");
    delete process.env.DEBUG;
    expect(() => fixture(proxyOptions)).toThrow(/OMEGA_BROWSER_ATTACH_ONLY/u);
  });

  it("remembers unsafe import-time diagnostics after the environment is cleared", async () => {
    vi.resetModules();
    vi.stubEnv("DEBUG", "pw:protocol");
    try {
      const fresh = await import("./index.js");
      vi.unstubAllEnvs();
      expect(() => fresh.createOmegaPlaywrightBrowserToolsProvider({ cdpEndpoint: endpoint, ...proxyOptions }))
        .toThrow(/OMEGA_BROWSER_ATTACH_ONLY/u);
    } finally { vi.resetModules(); }
  });

  it("rechecks before endpoint discovery when diagnostics are enabled after construction", async () => {
    const { internal } = fixture(proxyOptions);
    const hold = vi.spyOn(internal, "holdCdpEndpointScope").mockResolvedValue(vi.fn());
    const connect = vi.spyOn(chromium, "connectOverCDP").mockRejectedValue(new Error("unexpected connection"));
    vi.stubEnv("DEBUG", "pw:protocol");
    await expect(internal.connectCdpEndpoint(endpoint, undefined)).rejects.toThrow();
    expect(hold).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it("rechecks after endpoint discovery and releases its lease before connecting", async () => {
    const { internal } = fixture(proxyOptions);
    const release = vi.fn();
    vi.spyOn(internal, "holdCdpEndpointScope").mockImplementation(async () => {
      debug.enable("pw:protocol");
      delete process.env.DEBUG;
      return release;
    });
    const connect = vi.spyOn(chromium, "connectOverCDP").mockRejectedValue(new Error("unexpected connection"));
    await expect(internal.connectCdpEndpoint(endpoint, undefined)).rejects.toThrow();
    expect(release).toHaveBeenCalledOnce();
    expect(connect).not.toHaveBeenCalled();
  });

  it("refuses interceptor installation if diagnostics are enabled after construction", async () => {
    const { context, session, install } = fixture(proxyOptions);
    vi.stubEnv("DEBUG", "pw:protocol");
    await expect(install()).rejects.toThrow();
    expect(context.newCDPSession).not.toHaveBeenCalled();
    expect(session.send).not.toHaveBeenCalled();
  });

  it("detaches without enabling auth if diagnostics start during CDP session creation", async () => {
    const { context, session, install } = fixture(proxyOptions);
    vi.mocked(context.newCDPSession).mockImplementation(async () => {
      vi.stubEnv("DEBUG", "pw:protocol");
      return session as unknown as Awaited<ReturnType<BrowserContext["newCDPSession"]>>;
    });
    await expect(install()).rejects.toThrow();
    expect(session.send).not.toHaveBeenCalled();
    expect(session.listenerCount("Fetch.authRequired")).toBe(0);
    expect(session.detach).toHaveBeenCalledOnce();
  });

  it.each([
    ["environment", "Proxy"], ["programmatic", "Proxy"],
    ["environment", "Server"], ["programmatic", "Server"]
  ])("cancels auth without credentials when %s diagnostics start before a %s challenge", async (mode, source) => {
    const { session, install } = fixture({ ...proxyOptions, contextOptions: { httpCredentials: credentials } });
    await install();
    if (mode === "environment") vi.stubEnv("DEBUG", "pw:protocol");
    else { debug.enable("pw:protocol"); delete process.env.DEBUG; }
    challenge(session, source!);
    await flush();
    expect(replies(session)).toEqual([{
      requestId: "fixture-request", authChallengeResponse: { response: "CancelAuth" }
    }]);
    expect(JSON.stringify(session.send.mock.calls)).not.toContain(credentials.username);
    expect(JSON.stringify(session.send.mock.calls)).not.toContain(credentials.password);
  });
});

describe("cdpProxyCredentials", () => {
  it.each([
    ["JSON.stringify", (provider: object) => JSON.stringify(provider)],
    ["util.inspect", (provider: object) => inspect(provider, { depth: 10 })],
    ["Object.keys", (provider: object) => inspect(Object.keys(provider).map((key) => [
      key, (provider as Record<string, unknown>)[key]
    ]), { depth: 10 })],
    ["object spread", (provider: object) => inspect({ ...provider }, { depth: 10 })]
  ] as const)("keeps credentials out of provider %s", (_name, serialize) => {
    const { provider } = fixture(proxyOptions);
    const output = serialize(provider);
    expect(output).not.toContain(credentials.username);
    expect(output).not.toContain(credentials.password);
  });

  it("rejects credentials without allowedOrigins without exposing their values", () => {
    const construct = () => createOmegaPlaywrightBrowserToolsProvider({
      cdpEndpoint: endpoint, cdpProxyCredentials: credentials
    });
    expect(construct).toThrow(/cdpProxyCredentials.*allowedOrigins/u);
    try { construct(); } catch (error) {
      const diagnostic = inspect(error, { depth: 10 });
      expect(diagnostic).not.toContain(credentials.username);
      expect(diagnostic).not.toContain(credentials.password);
    }
  });

  it("answers a Proxy challenge before Fetch.enable resolves", async () => {
    const { session, install } = fixture(proxyOptions);
    let releaseEnable!: () => void;
    let signalEnableStarted!: () => void;
    const enablePending = new Promise<void>((resolve) => { releaseEnable = resolve; });
    const enableStarted = new Promise<void>((resolve) => { signalEnableStarted = resolve; });
    session.send.mockImplementation(async (method) => {
      if (method === "Fetch.enable") {
        challenge(session, "Proxy");
        signalEnableStarted();
        await enablePending;
      }
      return {};
    });
    let installed = false;
    const installation = install().then(() => { installed = true; });
    try {
      await enableStarted;
      await flush();
      expect(installed).toBe(false);
      expect(replies(session)).toEqual([{
        requestId: "fixture-request", authChallengeResponse: { response: "ProvideCredentials", ...credentials }
      }]);
    } finally {
      releaseEnable();
      await installation;
    }
  });

  it("enables auth handling and answers a Proxy challenge with the configured credentials", async () => {
    const { session, install } = fixture(proxyOptions);
    await install();
    expect(session.send).toHaveBeenCalledWith("Fetch.enable", {
      patterns: [{ urlPattern: "*", requestStage: "Request" }], handleAuthRequests: true
    });
    challenge(session, "Proxy");
    await flush();
    expect(replies(session)).toEqual([{
      requestId: "fixture-request", authChallengeResponse: { response: "ProvideCredentials", ...credentials }
    }]);
  });

  it("answers a Server challenge without proxy credentials", async () => {
    const { session, install } = fixture(proxyOptions);
    await install();
    challenge(session, "Server", "https://allowed.example");
    await flush();
    expect(replies(session)).toEqual([{
      requestId: "fixture-request", authChallengeResponse: { response: "Default" }
    }]);
    expect(JSON.stringify(replies(session))).not.toContain(credentials.password);
    expect(JSON.stringify(replies(session))).not.toContain(credentials.username);
  });

  it("preserves origin-scoped HTTP credentials for Server challenges", async () => {
    const httpCredentials = { username: "fixture-http-user", password: "fixture-http-password", origin: "https://allowed.example" };
    const { session, install } = fixture({ ...proxyOptions, contextOptions: { httpCredentials } });
    await install();
    challenge(session, "Server", "https://allowed.example");
    await flush();
    expect(replies(session)).toEqual([{
      requestId: "fixture-request", authChallengeResponse: {
        response: "ProvideCredentials", username: httpCredentials.username, password: httpCredentials.password
      }
    }]);
  });

  it("does not enable auth handling or register an auth listener without the option", async () => {
    const { session, install } = fixture();
    await install();
    const enableCalls = session.send.mock.calls.filter(([method]) => method === "Fetch.enable");
    expect(enableCalls.length).toBeGreaterThan(0);
    for (const [, params] of enableCalls) {
      expect(params).toEqual({ patterns: [{ urlPattern: "*", requestStage: "Request" }] });
      expect(params).not.toHaveProperty("handleAuthRequests");
    }
    expect(session.listenerCount("Fetch.authRequired")).toBe(0);
    challenge(session, "Proxy");
    await flush();
    expect(replies(session)).toEqual([]);
  });

  it.each([undefined, ""])("rejects credentials without a usable cdpEndpoint (%s) without exposing them", (cdpEndpoint) => {
    expect(() => createOmegaPlaywrightBrowserToolsProvider({ ...proxyOptions, cdpEndpoint })).toThrow(/cdpProxyCredentials.*cdpEndpoint/u);
    try {
      createOmegaPlaywrightBrowserToolsProvider({ ...proxyOptions, cdpEndpoint });
    } catch (error) {
      expect(String(error)).not.toContain(credentials.password);
      expect(String(error)).not.toContain(credentials.username);
    }
  });

  it("does not throw or log credential-bearing auth transport errors", async () => {
    const logs = ["error", "warn", "log", "info", "debug"].map((method) =>
      vi.spyOn(console, method as "error").mockImplementation(() => undefined));
    const { session, install } = fixture(proxyOptions);
    await install();
    session.send.mockImplementation(async (method) => {
      if (method === "Fetch.continueWithAuth") throw new Error(`fixture transport: ${credentials.username} ${credentials.password}`);
      return {};
    });
    challenge(session, "Proxy");
    await flush();
    expect(replies(session)).toHaveLength(1); // Prove that the rejecting transport was exercised.
    expect(logs.flatMap((log) => log.mock.calls)).toEqual([]);
  });

  it("sanitizes newCDPSession rejection across all console methods and error message/stack", async () => {
    const logs = (["error", "warn", "info", "log", "debug"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined));
    const { context, session, install } = fixture(proxyOptions);
    vi.mocked(context.newCDPSession).mockRejectedValue(new Error(`fixture session: ${credentials.username} ${credentials.password}`));
    const error = await install().catch((failure: unknown) => failure);
    expect(context.newCDPSession).toHaveBeenCalledOnce();
    expect(session.send).not.toHaveBeenCalled();
    expect(error).toBeInstanceOf(Error);
    for (const output of [(error as Error).message, (error as Error).stack,
      inspect(logs.flatMap((log) => log.mock.calls), { depth: 10 })]) {
      expect(output).not.toContain(credentials.username);
      expect(output).not.toContain(credentials.password);
    }
    expect((error as Error).cause).toBeUndefined();
    expect(logs.flatMap((log) => log.mock.calls)).toEqual([]);
  });

  it("sanitizes interceptor setup errors and detaches the failed session", async () => {
    const logs = (["error", "warn", "info", "log", "debug"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined));
    const { session, install } = fixture(proxyOptions);
    session.send.mockRejectedValue(new Error(`fixture setup: ${credentials.username} ${credentials.password}`));
    const error = await install().catch((failure: unknown) => failure);
    expect(session.send).toHaveBeenCalledWith("Fetch.enable", expect.any(Object));
    expect(error).toBeInstanceOf(Error);
    for (const output of [(error as Error).message, (error as Error).stack,
      inspect(logs.flatMap((log) => log.mock.calls), { depth: 10 })]) {
      expect(output).not.toContain(credentials.username);
      expect(output).not.toContain(credentials.password);
    }
    expect((error as Error).cause).toBeUndefined();
    expect(session.detach).toHaveBeenCalledOnce();
    expect(logs.flatMap((log) => log.mock.calls)).toEqual([]);
  });

  it("preserves the launched-browser proxy origin check", async () => {
    const { session, internal, install } = fixture({}, false);
    internal.originPolicyProxyCredentials = credentials;
    internal.originPolicyProxy = { server: "http://fixture-egress.example:3128" };
    await install();
    challenge(session, "Proxy");
    challenge(session, "Proxy", "http://fixture-egress.example:3128");
    await flush();
    expect(replies(session)).toEqual([
      { requestId: "fixture-request", authChallengeResponse: { response: "Default" } },
      { requestId: "fixture-request", authChallengeResponse: { response: "ProvideCredentials", ...credentials } }
    ]);
  });
});

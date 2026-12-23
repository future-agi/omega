import { beforeEach, describe, it, expect, vi } from "vitest";
import { discoverPlatformAgentTools } from "./agent-platform-tools.js";

const browserProviderMocks = vi.hoisted(() => {
  const provider = {
    close: vi.fn(async () => undefined),
    lockAgentInput: vi.fn(),
    unlockAgentInput: vi.fn(),
    isAgentInputLocked: vi.fn(() => false)
  };
  return {
    provider,
    // DEFECT C — the CLI now builds the provider and the tools separately so the HANDLE survives
    // (`createOmegaBrowserTools` is literally these two calls with the provider discarded).
    createOmegaPlaywrightBrowserToolsProvider: vi.fn((_options?: unknown) => provider),
    createBrowserToolsForProvider: vi.fn((_provider: unknown, _options?: unknown) => [] as unknown[]),
    chromiumExecutableAvailable: vi.fn(() => true)
  };
});

vi.mock("@omega/browser-tools-provider", () => browserProviderMocks);

describe("discoverPlatformAgentTools (graceful platform capabilities)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    browserProviderMocks.createBrowserToolsForProvider.mockReturnValue([]);
    browserProviderMocks.chromiumExecutableAvailable.mockReturnValue(true);
  });

  it("omits web_search when no search key is present, and says how to enable it", async () => {
    const { tools, notes } = await discoverPlatformAgentTools({ env: {}, braveApiKey: "", enableBrowser: false });
    expect(tools.find((t) => t.name === "web_search")).toBeUndefined();
    expect(notes.some((n) => n.includes("OMEGA_BRAVE_API_KEY"))).toBe(true);
  });

  it("adds web_search when a Brave key is provided", async () => {
    const { tools, notes } = await discoverPlatformAgentTools({ env: {}, braveApiKey: "test-key-123", enableBrowser: false });
    expect(tools.find((t) => t.name === "web_search")).toBeDefined();
    expect(notes.some((n) => n.startsWith("web_search: enabled"))).toBe(true);
  });

  it("never throws and always reports a browser note when browser discovery is enabled", async () => {
    const { notes } = await discoverPlatformAgentTools({ braveApiKey: "", enableBrowser: true });
    expect(browserProviderMocks.createOmegaPlaywrightBrowserToolsProvider).toHaveBeenCalledWith({
      headless: true,
      screenshot: false,
      resolveUploadAttachment: expect.any(Function),
      acceptDownloadAttachment: expect.any(Function)
    });
    expect(notes.some((n) => n.startsWith("browser:"))).toBe(true);
  });

  it("says once per browser that another chat cleared the profile, and only while that browser is open", async () => {
    browserProviderMocks.chromiumExecutableAvailable.mockReturnValue(true);
    let mark = "";
    let openedAfter = "";
    let state: unknown = { cookies: [], origins: [] };
    const profile = { name: "work", path: "/tmp/work.json", load: () => undefined, openedAfter: () => openedAfter, clearedSinceLoad: () => mark !== openedAfter, save: async () => mark === openedAfter, clear: async () => { mark = "own"; return true; } };
    browserProviderMocks.createOmegaPlaywrightBrowserToolsProvider.mockReturnValueOnce({ ...browserProviderMocks.provider, storageState: async () => state, close: async () => { state = undefined; } } as never);
    const control = (await discoverPlatformAgentTools({ env: {}, enableBrowser: true, browserProfile: profile })).browserProfile!;
    expect(await control.clearedElsewhere()).toBe(false);
    mark = "other-1";
    expect([await control.clearedElsewhere(), await control.clearedElsewhere()]).toEqual([true, false]);
    openedAfter = mark; // a fresh browser
    expect(await control.clearedElsewhere()).toBe(false);
    mark = "other-2";
    expect(await control.save()).toBe(false); // a refused save has told the user already
    expect(await control.clearedElsewhere()).toBe(false);
    openedAfter = mark;
    await control.clear();
    expect([control.clearedSinceOpen(), await control.clearedElsewhere()]).toEqual([true, false]);
  });

  it("reads a persistent profile each time a browser opens, and exposes save/clear controls", async () => {
    let saved: unknown = { cookies: [{ name: "sid", value: "saved" }], origins: [] };
    const events: string[] = [];
    const profile = {
      name: "work",
      path: "/private/omega/browser-profiles/work.json",
      load: vi.fn(() => saved),
      openedAfter: () => "clear-1",
      clearedSinceLoad: () => true,
      save: vi.fn(async () => { events.push("save"); return true; }),
      clear: vi.fn(async () => { saved = undefined; await Promise.resolve(); events.push("clear"); return true; })
    };
    browserProviderMocks.provider.close.mockImplementationOnce(async () => { events.push("close"); return undefined; });
    const platform = await discoverPlatformAgentTools({ braveApiKey: "", enableBrowser: true, browserProfile: profile });
    expect(profile.load).not.toHaveBeenCalled();
    const calls = browserProviderMocks.createOmegaPlaywrightBrowserToolsProvider.mock.calls;
    const { contextOptions } = calls.at(-1)![0] as { contextOptions: { storageState: unknown } };
    expect(contextOptions.storageState).toEqual({ cookies: [{ name: "sid", value: "saved" }], origins: [] });
    expect(profile.load).toHaveBeenCalledTimes(1);
    expect(platform.browserProfile?.name).toBe("work");
    expect(platform.browserProfile?.clearedSinceOpen()).toBe(true);
    // The session can end right after the clear: the clear and the browser's close come first.
    const cleared = platform.browserProfile!.clear();
    expect(await platform.browserProfile?.save()).toBe(true);
    expect(await cleared).toBe(true);
    expect(events).toEqual(["clear", "close", "save"]);
    expect(profile.save).toHaveBeenCalledWith(undefined, "clear-1");
    expect(contextOptions.storageState).toEqual({ cookies: [], origins: [] });
  });

  it("attaches to the configured Chrome endpoint instead of applying a saved profile", async () => {
    const profile = { name: "work", path: "/tmp/work.json", load: vi.fn(() => ({ cookies: [] })), openedAfter: () => "", clearedSinceLoad: () => false, save: vi.fn(async () => true), clear: vi.fn(async () => true) };
    await discoverPlatformAgentTools({ braveApiKey: "", enableBrowser: true, browserProfile: profile, browserCdpEndpoint: "http://127.0.0.1:9222" });
    expect(browserProviderMocks.createOmegaPlaywrightBrowserToolsProvider).toHaveBeenCalledWith(expect.objectContaining({ cdpEndpoint: "http://127.0.0.1:9222" }));
    expect(browserProviderMocks.createOmegaPlaywrightBrowserToolsProvider.mock.calls[0]?.[0]).not.toHaveProperty("contextOptions");
    expect(profile.load).not.toHaveBeenCalled();
  });

  it("attaches to a configured CDP endpoint without requiring a local Chromium executable", async () => {
    browserProviderMocks.chromiumExecutableAvailable.mockReturnValue(false);
    const { notes } = await discoverPlatformAgentTools({
      env: { OMEGA_BROWSER_CDP_ENDPOINT: " http://127.0.0.1:9222 " },
      braveApiKey: "",
      enableBrowser: true
    });
    expect(browserProviderMocks.createOmegaPlaywrightBrowserToolsProvider).toHaveBeenCalledWith(expect.objectContaining({
      cdpEndpoint: "http://127.0.0.1:9222"
    }));
    expect(notes).toContain("browser: enabled (attached over CDP, 0 tools)");
  });

  it("forwards headed mode and an optional exact-origin allowlist to the browser provider", async () => {
    const browserAllowedOrigins = ["https://example.test", "https://api.example.test"] as const;
    const { notes } = await discoverPlatformAgentTools({
      braveApiKey: "",
      enableBrowser: true,
      browserHeadless: false,
      browserAllowedOrigins
    });

    expect(browserProviderMocks.createOmegaPlaywrightBrowserToolsProvider).toHaveBeenCalledWith({
      headless: false,
      screenshot: false,
      allowedOrigins: browserAllowedOrigins,
      resolveUploadAttachment: expect.any(Function),
      acceptDownloadAttachment: expect.any(Function)
    });
    expect(notes).toContain("browser: enabled (visible/headed Chromium, 0 tools)");
  });

  it("forwards the denied origins and the IP-literal block to the browser provider, and only when set", async () => {
    await discoverPlatformAgentTools({
      braveApiKey: "",
      enableBrowser: true,
      browserAllowedOrigins: ["https://example.test"],
      browserDeniedOrigins: ["https://ads.example.test", "*.tracker.test"],
      browserBlockIpLiterals: true
    });
    expect(browserProviderMocks.createOmegaPlaywrightBrowserToolsProvider).toHaveBeenCalledWith({
      headless: true,
      screenshot: false,
      allowedOrigins: ["https://example.test"],
      deniedOrigins: ["https://ads.example.test", "*.tracker.test"],
      blockIpLiterals: true,
      resolveUploadAttachment: expect.any(Function),
      acceptDownloadAttachment: expect.any(Function)
    });
    browserProviderMocks.createOmegaPlaywrightBrowserToolsProvider.mockClear();
    await discoverPlatformAgentTools({ braveApiKey: "", enableBrowser: true, browserDeniedOrigins: [], browserBlockIpLiterals: false });
    expect(browserProviderMocks.createOmegaPlaywrightBrowserToolsProvider).toHaveBeenCalledWith({
      headless: true,
      screenshot: false,
      resolveUploadAttachment: expect.any(Function),
      acceptDownloadAttachment: expect.any(Function)
    });
  });

  it("reports the actionable install command without attaching unusable browser tools", async () => {
    browserProviderMocks.createBrowserToolsForProvider.mockReturnValue([{ name: "browser_open" }]);
    browserProviderMocks.chromiumExecutableAvailable.mockReturnValue(false);

    const platform = await discoverPlatformAgentTools({ braveApiKey: "", enableBrowser: true });

    expect(platform.tools.map((tool) => tool.name)).not.toContain("browser_open");
    expect(platform.browserProvider).toBeUndefined();
    expect(browserProviderMocks.createOmegaPlaywrightBrowserToolsProvider).not.toHaveBeenCalled();
    expect(platform.notes).toContain(
      "browser: unavailable (no Playwright Chromium or supported system Chrome/Chromium/Edge executable; run `npx -y playwright@1.65.1 install chromium`; `omega doctor` shows what is missing)"
    );
  });

  it("skips browser discovery entirely when disabled", async () => {
    const { notes } = await discoverPlatformAgentTools({ braveApiKey: "", enableBrowser: false });
    expect(browserProviderMocks.createOmegaPlaywrightBrowserToolsProvider).not.toHaveBeenCalled();
    expect(notes.some((n) => n.startsWith("browser:"))).toBe(false);
  });
});

describe("DEFECT C — the browser provider HANDLE survives discovery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    browserProviderMocks.createBrowserToolsForProvider.mockReturnValue([]);
    browserProviderMocks.chromiumExecutableAvailable.mockReturnValue(true);
  });

  it("returns the provider so close()/lock/unlock are reachable from the CLI", async () => {
    const platform = await discoverPlatformAgentTools({ braveApiKey: "", enableBrowser: true });
    // Before this, `createOmegaBrowserTools` constructed the provider and dropped it: there was no
    // browser to take over AND no handle with which to take it over.
    expect(platform.browserProvider).toBeDefined();
    expect(platform.browserProvider?.isAgentInputLocked()).toBe(false);
    platform.browserProvider?.lockAgentInput();
    expect(browserProviderMocks.provider.lockAgentInput).toHaveBeenCalled();
    await platform.browserProvider?.close();
    expect(browserProviderMocks.provider.close).toHaveBeenCalled();
  });

  it("omits the handle when the browser is disabled", async () => {
    const platform = await discoverPlatformAgentTools({ braveApiKey: "", enableBrowser: false });
    expect(platform.browserProvider).toBeUndefined();
  });
});

describe("the consequential-call approver reaches the browser provider", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    browserProviderMocks.createBrowserToolsForProvider.mockReturnValue([]);
    browserProviderMocks.chromiumExecutableAvailable.mockReturnValue(true);
  });
  const lastOptions = (): Record<string, unknown> =>
    browserProviderMocks.createOmegaPlaywrightBrowserToolsProvider.mock.calls.at(-1)?.[0] as Record<string, unknown>;

  it("builds the provider with the host's browserConfirmConsequential as confirmConsequential", async () => {
    const approver = vi.fn(async () => true);
    await discoverPlatformAgentTools({ env: {}, braveApiKey: "", enableBrowser: true, browserConfirmConsequential: approver });
    expect(lastOptions()["confirmConsequential"]).toBe(approver);
  });

  it("passes no approver when the host gave none, so the provider refuses a consequential call", async () => {
    await discoverPlatformAgentTools({ env: {}, braveApiKey: "", enableBrowser: true });
    expect(lastOptions()).not.toHaveProperty("confirmConsequential");
  });

  it("does not turn an approver on the prototype into the provider's own option", async () => {
    const inherited = vi.fn(async () => true);
    const options = Object.create({ browserConfirmConsequential: inherited }) as NonNullable<Parameters<typeof discoverPlatformAgentTools>[0]>;
    Object.assign(options, { env: {}, braveApiKey: "", enableBrowser: true });
    await discoverPlatformAgentTools(options);
    expect(lastOptions()).not.toHaveProperty("confirmConsequential");
  });
});

describe("browser file uploads are on by default in the cli host", () => {
  type Resolver = (attachmentId: string, sessionId: string | undefined) => unknown;
  const providerOptions = (): Record<string, unknown> =>
    browserProviderMocks.createOmegaPlaywrightBrowserToolsProvider.mock.calls.at(-1)?.[0] as Record<string, unknown>;

  beforeEach(() => {
    vi.clearAllMocks();
    browserProviderMocks.createBrowserToolsForProvider.mockReturnValue([]);
    browserProviderMocks.chromiumExecutableAvailable.mockReturnValue(true);
  });

  it("hands the provider a resolver backed by the session's attachment store", async () => {
    const platform = await discoverPlatformAgentTools({ env: {}, braveApiKey: "", enableBrowser: true });
    expect(platform.uploadAttachments).toBeDefined();
    const resolve = providerOptions()["resolveUploadAttachment"] as Resolver;
    expect(typeof resolve).toBe("function");
    const id = platform.uploadAttachments!.add({ name: "/home/me/report.csv", mimeType: "text/csv", bytes: new Uint8Array([104, 105]) })!;
    expect(await resolve(id, undefined)).toEqual({ name: "report.csv", mimeType: "text/csv", bytes: new Uint8Array([104, 105]) });
    expect(await resolve("att-not-issued", undefined)).toBeUndefined();
    expect(await resolve(id, "another-session")).toBeUndefined();
  });

  it("offers bounded browser downloads through a per-session attachment store", async () => {
    const platform = await discoverPlatformAgentTools({ env: {}, braveApiKey: "", enableBrowser: true });
    expect(platform.downloadAttachments).toBeDefined();
    const accept = providerOptions()["acceptDownloadAttachment"] as (file: { name: string; mimeType?: string; bytes: Uint8Array; pageUrl: string }, sessionId: string | undefined) => string | undefined;
    const id = accept({ name: "clip.mp4", mimeType: "video/mp4", bytes: new Uint8Array([1, 2]), pageUrl: "https://example.test" }, undefined)!;
    expect(id).toMatch(/^att-/u);
    expect(platform.downloadAttachments!.resolve(id, undefined)).toEqual({ name: "clip.mp4", mimeType: "video/mp4", bytes: new Uint8Array([1, 2]) });
    expect(platform.downloadAttachments!.add({ name: "too-big", mimeType: "application/octet-stream", bytes: new Uint8Array(25 * 1024 * 1024 + 1) })).toBeUndefined();
  });

  it("each discovery (one chat session) gets its own store: another session's id does not resolve", async () => {
    const first = await discoverPlatformAgentTools({ env: {}, braveApiKey: "", enableBrowser: true });
    const second = await discoverPlatformAgentTools({ env: {}, braveApiKey: "", enableBrowser: true });
    const id = first.uploadAttachments!.add({ name: "a.png", mimeType: "image/png", bytes: new Uint8Array([1]) })!;
    const resolveSecond = providerOptions()["resolveUploadAttachment"] as Resolver;
    expect(await resolveSecond(id, undefined)).toBeUndefined();
  });

  it("keeps a host's own resolver instead of the store", async () => {
    const own = vi.fn(() => undefined);
    const platform = await discoverPlatformAgentTools({ env: {}, braveApiKey: "", enableBrowser: true, resolveUploadAttachment: own });
    expect(providerOptions()["resolveUploadAttachment"]).toBe(own);
    expect(platform.uploadAttachments).toBeUndefined();
  });

  it("opts out with browserUploads: false or OMEGA_BROWSER_UPLOADS=0", async () => {
    for (const options of [
      { env: {}, browserUploads: false },
      { env: { OMEGA_BROWSER_UPLOADS: "0" } },
      { env: { OMEGA_BROWSER_UPLOADS: "false" } },
      { env: { OMEGA_BROWSER_UPLOADS: "off" } },
      { env: { OMEGA_BROWSER_UPLOADS: "no" } },
      { env: { OMEGA_BROWSER_UPLOADS: " OFF " } },
      { env: { OMEGA_BROWSER_UPLOADS: "False" } },
      { env: { OMEGA_BROWSER_UPLOADS: " 0 " } }
    ]) {
      const platform = await discoverPlatformAgentTools({ braveApiKey: "", enableBrowser: true, ...options });
      expect(providerOptions(), JSON.stringify(options)).not.toHaveProperty("resolveUploadAttachment");
      expect(platform.uploadAttachments, JSON.stringify(options)).toBeUndefined();
    }
    const on = await discoverPlatformAgentTools({ env: { OMEGA_BROWSER_UPLOADS: "1" }, braveApiKey: "", enableBrowser: true });
    expect(on.uploadAttachments).toBeDefined();
  });

  it("keeps a host download sink and allows downloads to be disabled", async () => {
    const own = vi.fn(() => "workspace/file.mp4");
    const withHost = await discoverPlatformAgentTools({ env: {}, braveApiKey: "", enableBrowser: true, acceptDownloadAttachment: own });
    expect(withHost.downloadAttachments).toBeUndefined();
    expect(providerOptions()["acceptDownloadAttachment"]).toBe(own);
    const disabled = await discoverPlatformAgentTools({ env: { OMEGA_BROWSER_DOWNLOADS: "0" }, braveApiKey: "", enableBrowser: true });
    expect(disabled.downloadAttachments).toBeUndefined();
    expect(providerOptions()).not.toHaveProperty("acceptDownloadAttachment");
  });

  it("the opt-out also beats a host's own resolver", async () => {
    const own = vi.fn(() => undefined);
    for (const options of [{ env: {}, browserUploads: false }, { env: { OMEGA_BROWSER_UPLOADS: "0" } }]) {
      const platform = await discoverPlatformAgentTools({ braveApiKey: "", enableBrowser: true, resolveUploadAttachment: own, ...options });
      expect(providerOptions(), JSON.stringify(options)).not.toHaveProperty("resolveUploadAttachment");
      expect(platform.uploadAttachments, JSON.stringify(options)).toBeUndefined();
    }
  });

  it("reads the upload options from the options object itself, not from Object.prototype", async () => {
    const polluted = vi.fn(() => undefined);
    const proto = Object.prototype as unknown as Record<string, unknown>;
    proto["resolveUploadAttachment"] = polluted;
    proto["browserUploads"] = false;
    try {
      const platform = await discoverPlatformAgentTools({ env: {}, braveApiKey: "", enableBrowser: true });
      expect(platform.uploadAttachments).toBeDefined();
      expect(providerOptions()["resolveUploadAttachment"]).toBeTypeOf("function");
      expect(providerOptions()["resolveUploadAttachment"]).not.toBe(polluted);
    } finally {
      delete proto["resolveUploadAttachment"];
      delete proto["browserUploads"];
    }
  });

  it("makes no store when no browser is attached", async () => {
    browserProviderMocks.chromiumExecutableAvailable.mockReturnValue(false);
    const platform = await discoverPlatformAgentTools({ env: {}, braveApiKey: "", enableBrowser: true });
    expect(platform.uploadAttachments).toBeUndefined();
    const disabled = await discoverPlatformAgentTools({ env: {}, braveApiKey: "", enableBrowser: false });
    expect(disabled.uploadAttachments).toBeUndefined();
  });
});

describe("discoverPlatformAgentTools picks the search provider from its key alone", () => {
  const webSearchNote = (notes: readonly string[]) => notes.find((n) => n.startsWith("web_search:"));

  it("attaches web_search with only TAVILY_API_KEY set", async () => {
    const { tools, notes } = await discoverPlatformAgentTools({ env: { TAVILY_API_KEY: "k" }, enableBrowser: false });
    expect(tools.filter((t) => t.name === "web_search")).toHaveLength(1);
    expect(webSearchNote(notes)).toBe("web_search: enabled (Tavily Search, from TAVILY_API_KEY)");
  });

  it("attaches web_search for each key in the auto order", async () => {
    const cases: ReadonlyArray<readonly [Record<string, string>, string]> = [
      [{ EXA_API_KEY: "k" }, "Exa Search, from EXA_API_KEY"],
      [{ FIRECRAWL_API_KEY: "k" }, "Firecrawl Search, from FIRECRAWL_API_KEY"],
      [{ YOUCOM_API_KEY: "k" }, "You.com Search, from YOUCOM_API_KEY"],
      [{ PERPLEXITY_API_KEY: "k" }, "Perplexity, from PERPLEXITY_API_KEY"],
      [{ PARALLEL_API_KEY: "k", TAVILY_API_KEY: "k" }, "Parallel Search, from PARALLEL_API_KEY"],
      [{ BRAVE_API_KEY: "k", TAVILY_API_KEY: "k" }, "Brave Search, from BRAVE_API_KEY"]
    ];
    for (const [env, picked] of cases) {
      const { tools, notes } = await discoverPlatformAgentTools({ env, enableBrowser: false });
      expect(tools.some((t) => t.name === "web_search")).toBe(true);
      expect(webSearchNote(notes)).toBe(`web_search: enabled (${picked})`);
    }
  });

  it("follows OMEGA_SEARCH_PROVIDER, as the library does", async () => {
    const { notes } = await discoverPlatformAgentTools({
      env: { OMEGA_SEARCH_PROVIDER: "tavily", BRAVE_API_KEY: "k", TAVILY_API_KEY: "k" },
      enableBrowser: false
    });
    expect(webSearchNote(notes)).toBe("web_search: enabled (Tavily Search, named by OMEGA_SEARCH_PROVIDER)");
    // Before, the CLI ignored OMEGA_SEARCH_PROVIDER and attached Parallel whenever its key was set.
    const google = await discoverPlatformAgentTools({
      env: { OMEGA_SEARCH_PROVIDER: "google", GOOGLE_SEARCH_API_KEY: "k", GOOGLE_SEARCH_CX: "cx" },
      enableBrowser: false
    });
    expect(webSearchNote(google.notes)).toBe(
      "web_search: enabled (Google Programmable Search, named by OMEGA_SEARCH_PROVIDER); Google ends this API for everyone on 1 January 2027"
    );
    const overParallel = await discoverPlatformAgentTools({
      env: { OMEGA_SEARCH_PROVIDER: "tavily", PARALLEL_API_KEY: "k", TAVILY_API_KEY: "k" },
      enableBrowser: false
    });
    expect(webSearchNote(overParallel.notes)).toBe("web_search: enabled (Tavily Search, named by OMEGA_SEARCH_PROVIDER)");
  });

  it("gives a named provider without its key, or an unknown name, DuckDuckGo even with a Parallel or Brave key", async () => {
    const missingKey = await discoverPlatformAgentTools({
      env: { OMEGA_SEARCH_PROVIDER: "exa", PARALLEL_API_KEY: "k", BRAVE_API_KEY: "k" },
      enableBrowser: false
    });
    expect(missingKey.tools.some((t) => t.name === "web_search")).toBe(false);
    expect(webSearchNote(missingKey.notes)).toBe("web_search: using duckduckgo (keyless) — set EXA_API_KEY for Exa Search.");
    const unknown = await discoverPlatformAgentTools({
      env: { OMEGA_SEARCH_PROVIDER: "bogus", PARALLEL_API_KEY: "k", BRAVE_API_KEY: "k" },
      enableBrowser: false
    });
    expect(unknown.tools.some((t) => t.name === "web_search")).toBe(false);
    expect(webSearchNote(unknown.notes)).toMatch(/^web_search: unknown search provider "bogus"; using duckduckgo \(keyless\)/u);
  });

  it("never picks Google from its key: the Google key and CX alone attach nothing", async () => {
    const { tools, notes } = await discoverPlatformAgentTools({
      env: { GOOGLE_SEARCH_API_KEY: "k", GOOGLE_SEARCH_CX: "cx" },
      enableBrowser: false
    });
    expect(tools.some((t) => t.name === "web_search")).toBe(false);
    expect(webSearchNote(notes)).toMatch(/^web_search: set /);
  });

  it("attaches nothing when the named provider has no key, and says which variable to set", async () => {
    const { tools, notes } = await discoverPlatformAgentTools({
      env: { OMEGA_SEARCH_PROVIDER: "exa", TAVILY_API_KEY: "k" },
      enableBrowser: false
    });
    expect(tools.some((t) => t.name === "web_search")).toBe(false);
    expect(webSearchNote(notes)).toBe("web_search: using duckduckgo (keyless) — set EXA_API_KEY for Exa Search.");
  });

  it("lists the variable of every provider in the auto order when no key is set", async () => {
    const { notes } = await discoverPlatformAgentTools({ env: {}, enableBrowser: false });
    expect(webSearchNote(notes)).toBe(
      "web_search: set PARALLEL_API_KEY, OMEGA_BRAVE_API_KEY, TAVILY_API_KEY, EXA_API_KEY, FIRECRAWL_API_KEY, YOUCOM_API_KEY, PERPLEXITY_API_KEY, SERPER_API_KEY, SERPAPI_API_KEY or CONTEXT_DEV_API_KEY to enable"
    );
  });

  it("sends the keyed port's requests through fetchImpl", async () => {
    const hosts: string[] = [];
    const fetchImpl = async (url: string) => {
      hosts.push(new URL(url).host);
      return new Response(JSON.stringify({ results: [{ title: "T", url: "https://example.com/t", content: "c" }] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    };
    const { tools } = await discoverPlatformAgentTools({ env: { TAVILY_API_KEY: "k" }, fetchImpl, enableBrowser: false });
    const webSearch = tools.find((t) => t.name === "web_search");
    const out = (await webSearch!.execute({ query: "node" }, {} as never)) as { ok: boolean; backend: string };
    expect(out).toMatchObject({ ok: true, backend: "tavily-search" });
    expect(hosts).toEqual(["api.tavily.com"]);
  });

  it("an explicit key option overrides the environment", async () => {
    const { notes } = await discoverPlatformAgentTools({
      env: { BRAVE_API_KEY: "k", TAVILY_API_KEY: "k" },
      braveApiKey: "",
      enableBrowser: false
    });
    expect(webSearchNote(notes)).toBe("web_search: enabled (Tavily Search, from TAVILY_API_KEY)");
    const parallel = await discoverPlatformAgentTools({ env: { TAVILY_API_KEY: "k" }, parallelApiKey: "p", enableBrowser: false });
    expect(webSearchNote(parallel.notes)).toBe("web_search: enabled (Parallel Search, from PARALLEL_API_KEY)");
  });
});

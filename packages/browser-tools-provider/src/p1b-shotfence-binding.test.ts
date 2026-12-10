import { createRequire } from "node:module";
import { InMemoryPermissionStore, PermissionController } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright";
import type { ToolDefinition, ToolExecutionContext } from "@omega/core";
import * as api from "./index.js";
import * as proxy from "./origin-policy-proxy.js";
import * as scope from "./cdp-endpoint-scope.js";
import { canonicalCdpEndpointScope, cdpEndpointLockPath } from "./cdp-endpoint-lockfile.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB", "base64");
const ENDPOINT = "ws://127.0.0.1:1234/" + "ab".repeat(32) + "/devtools/browser/abc";
const SENTINEL = "ab".repeat(32);
const HEADER = "synthetic-header-marker";
const dirs: string[] = [];
const providers: api.OmegaPlaywrightBrowserToolsProvider[] = [];
const directory = () => { const d = mkdtempSync(join(tmpdir(), "p1b-binding-")); dirs.push(d); return d; };
function make(options: Record<string, unknown> = {}) {
  const p = api.createOmegaPlaywrightBrowserToolsProvider({ screenshot: false, stateDirectory: directory(), ...options } as api.OmegaBrowserToolsProviderOptions);
  providers.push(p);
  return p;
}
function fakeBrowser() {
  const cookies: unknown[] = [];
  const localStorage = new Map<string, string>();
  const history: string[] = [];
  const page = Object.assign(new EventEmitter(), {
    url: () => "http://127.0.0.1/fixture",
    title: async () => "fixture",
    isClosed: () => false,
    screenshot: vi.fn(async () => PNG),
    locator: () => ({ innerText: async () => "fixture", ariaSnapshot: async () => "- document" }),
    evaluate: vi.fn(async () => ({ items: [], total: 0, truncated: false, visibleTotal: 0, visibleTruncated: false })),
    bringToFront: async () => undefined,
    mainFrame: () => ({}),
    goto: async (url: string) => { history.push(url); return null; },
  });
  const context = Object.assign(new EventEmitter(), {
    pages: () => [page], newPage: async () => page,
    addInitScript: async () => undefined, close: async () => undefined,
    cookies: async () => [...cookies], addCookies: async (v: unknown[]) => { cookies.push(...v); },
    newCDPSession: async () => ({ send: async () => ({ targetInfo: { targetId: "fixture" } }), detach: async () => undefined }),
  });
  const browser = Object.assign(new EventEmitter(), {
    contexts: () => [context], newContext: vi.fn(async () => context),
    close: vi.fn(async () => undefined), isConnected: () => true, version: () => "140.0",
  });
  return { page, context, browser, cookies, localStorage, history };
}
function installPage(p: api.OmegaPlaywrightBrowserToolsProvider, f = fakeBrowser()) {
  Object.assign(p, { page: f.page, context: f.context, browser: f.browser });
  return f;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { resolve, promise };
}
function leakedError(): Error {
  const e = new Error(`connectOverCDP failed\nCall log:\n  - <ws connecting> ${ENDPOINT} ${HEADER}`, { cause: new Error(ENDPOINT + HEADER) });
  e.stack = `${e.name}: ${e.message}\n  at ${ENDPOINT}`;
  return e;
}
function errorText(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  while (error && !seen.has(error)) {
    seen.add(error);
    if (error instanceof Error) { parts.push(error.name, error.message, error.stack ?? ""); error = error.cause; }
    else { parts.push(String(error)); break; }
  }
  return parts.join("\n");
}
const clean = (text: string) => {
  expect(text).not.toContain(SENTINEL);
  expect(text).not.toContain(ENDPOINT);
  expect(text).not.toContain(HEADER);
  expect(text).not.toContain("Call log:");
};
const outcome = async (p: Promise<unknown>) => p.then(() => undefined, e => e);
const tool = (p: api.OmegaPlaywrightBrowserToolsProvider, name: string) => api.createBrowserToolsForProvider(p).find(t => t.name === name)!;
afterEach(async () => {
  for (const p of providers.splice(0)) await p.close().catch(() => undefined);
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("P1B model pixel fence", () => {
  it.each(["snapshot", "capturePng", "browser_snapshot"])("refuses locked %s before screenshot or media", async path => {
    const p = make(); const f = installPage(p); const emitMedia = vi.fn(); p.lockAgentInput();
    const result = path === "snapshot" ? p.snapshot({ action: "snapshot", includeScreenshot: true })
      : path === "capturePng" ? p.capturePng() : Promise.resolve(tool(p, path).execute({ includeScreenshot: true }, { emitMedia } as unknown as ToolExecutionContext));
    const error = await outcome(result);
    expect(errorText(error)).toContain("[OMEGA_BROWSER_OBSERVATION_SUSPENDED]");
    expect(f.page.screenshot).not.toHaveBeenCalled(); expect(emitMedia).not.toHaveBeenCalled();
  });
  it.each(["snapshot", "capturePng", "browser_snapshot"])("drops in-flight %s even after lock then unlock", async path => {
    const p = make(); const f = installPage(p); const shot = deferred<Buffer>(); const entered = deferred<void>();
    f.page.screenshot.mockImplementation(() => { entered.resolve(); return shot.promise; });
    const emitMedia = vi.fn(() => ({ accepted: true }));
    const result = path === "snapshot" ? p.snapshot({ action: "snapshot", includeScreenshot: true })
      : path === "capturePng" ? p.capturePng() : Promise.resolve(tool(p, path).execute({ includeScreenshot: true }, { emitMedia } as unknown as ToolExecutionContext));
    const finished = outcome(result); await entered.promise; p.lockAgentInput(); p.unlockAgentInput(); shot.resolve(PNG);
    expect(errorText(await finished)).toContain("[OMEGA_BROWSER_OBSERVATION_SUSPENDED]");
    expect(emitMedia).not.toHaveBeenCalled();
  });
  it("rechecks the wrapper publication boundary after a completed capture", async () => {
    const p = make(); installPage(p); const original = p.snapshot.bind(p);
    vi.spyOn(p, "snapshot").mockImplementation(async options => { const result = await original(options); p.lockAgentInput(); p.unlockAgentInput(); return result; });
    const emitMedia = vi.fn(() => ({ accepted: true }));
    const result = await outcome(Promise.resolve(tool(p, "browser_snapshot").execute({ includeScreenshot: true }, { emitMedia } as unknown as ToolExecutionContext)));
    expect(errorText(result)).toContain("[OMEGA_BROWSER_OBSERVATION_SUSPENDED]"); expect(emitMedia).not.toHaveBeenCalled();
  });
  it("keeps unlocked PNG capture available", async () => {
    const p = make(); installPage(p); expect((await p.capturePng())?.bytes).toEqual(PNG);
  });
});

describe("P1B constructor workspace binding", () => {
  it.each([null, {}, [], "workspace", { profileId: "p" }, { workspaceId: "" }, Object.create({ workspaceId: "a" })])("rejects malformed binding %# at construction", binding => {
    expect(() => make({ workspaceBinding: binding })).toThrow(/OMEGA_BROWSER_WORKSPACE_BINDING/);
  });
  it.each([undefined, { workspaceId: "b", profileId: "p" }, { workspaceId: "a", profileId: "other" }])("refuses foreign or unbound endpoint holder %#", async other => {
    const stateDirectory = directory(); const f = fakeBrowser(); const connect = vi.spyOn(chromium, "connectOverCDP").mockResolvedValue(f.browser as unknown as Browser);
    const binding = { workspaceId: "a", profileId: "p" };
    const a = make({ cdpEndpoint: ENDPOINT, stateDirectory, workspaceBinding: binding });
    binding.workspaceId = "b";
    await a.listTabs();
    const b = make({ cdpEndpoint: ENDPOINT, stateDirectory, workspaceBinding: other });
    expect(await outcome(b.listTabs())).toBeInstanceOf(Error);
    expect(connect).toHaveBeenCalledTimes(1);
  });
  it("allows same-binding reattach and retains legacy unbound attachment", async () => {
    const stateDirectory = directory(); const f = fakeBrowser(); vi.spyOn(chromium, "connectOverCDP").mockResolvedValue(f.browser as unknown as Browser);
    const options = { cdpEndpoint: ENDPOINT, stateDirectory, workspaceBinding: { workspaceId: "same" } };
    await make(options).listTabs(); await make(options).listTabs();
  });
  it("refuses a foreign-process lockfile scope before connect", async () => {
    const stateDirectory = directory(); const lockdir = join(stateDirectory, scope.CDP_ENDPOINT_LOCK_DIRECTORY); mkdirSync(lockdir);
    const held = canonicalCdpEndpointScope({ allowedOrigins: undefined, workspaceBinding: { workspaceId: "a" } } as Parameters<typeof canonicalCdpEndpointScope>[0]);
    writeFileSync(cdpEndpointLockPath(lockdir, scope.cdpEndpointKey(ENDPOINT)), JSON.stringify({ endpoint: "ws://127.0.0.1:1234", holders: [{ pid: process.ppid, host: hostname(), token: "foreign-process-fixture", scope: held.scope, described: held.described }] }));
    const f = fakeBrowser(); const connect = vi.spyOn(chromium, "connectOverCDP").mockResolvedValue(f.browser as unknown as Browser);
    const p = make({ cdpEndpoint: ENDPOINT, stateDirectory, workspaceBinding: { workspaceId: "b" } });
    expect(await outcome(p.listTabs())).toBeInstanceOf(Error); expect(connect).not.toHaveBeenCalled();
  });
});

describe("P1B attach error sanitization", () => {
  it.each(["direct", "persistent", "container"])("sanitizes %s errors in throws, tools, console and provider events", async path => {
    const logged: unknown[][] = [];
    for (const key of Object.getOwnPropertyNames(console)) {
      if (typeof (console as unknown as Record<string, unknown>)[key] === "function") {
        vi.spyOn(console, key as "log").mockImplementation((...args: unknown[]) => { logged.push(args); });
      }
    }
    const connect = vi.spyOn(chromium, "connectOverCDP").mockRejectedValue(leakedError());
    const p = make(path === "container" ? { containerResolver: { resolve: async () => ({ cdpEndpoint: ENDPOINT, vncEndpoint: { host: "127.0.0.1", cdpPort: 1234, novncPort: 1235 } }), peek: () => undefined } }
      : { cdpEndpoint: ENDPOINT, ...(path === "persistent" ? { persistentCdpSession: { sessionId: "session" } } : {}) });
    p.bindSession("session"); const events: unknown[] = []; p.onDisconnect(() => events.push("disconnect")); p.subscribeTabs(tabs => events.push(tabs));
    const error = await outcome(p.listTabs());
    const toolError = await outcome(Promise.resolve(tool(p, "browser_snapshot").execute({}, {} as ToolExecutionContext)));
    expect(connect).toHaveBeenCalledTimes(2);
    expect(error).toBeInstanceOf(Error);
    clean(errorText(error)); clean(errorText(toolError)); clean(JSON.stringify(logged)); clean(JSON.stringify(events));
    expect(errorText(error)).toContain("OMEGA_BROWSER_CDP_ATTACH_FAILED");
    expect((error as Error).cause).toMatchObject({ name: "Error" });
  });
});

describe("P1B trusted attach-only", () => {
  it.each([undefined, null, {}, "not-a-function"])("rejects missing or nonfunction trusted resolver %#", resolver => {
    expect(() => make({ attachOnly: true, trustedAttachResolver: resolver })).toThrow(/OMEGA_BROWSER_ATTACH_ONLY/);
  });
  it.each(["direct", "persistent", "container"])("rejects legacy %s endpoint selection in attachOnly mode", path => {
    const selector = path === "container" ? { containerResolver: { resolve: async () => undefined, peek: () => undefined } }
      : { cdpEndpoint: ENDPOINT, ...(path === "persistent" ? { persistentCdpSession: { sessionId: "s" } } : {}) };
    expect(() => make({ attachOnly: true, trustedAttachResolver: async () => ({ cdpEndpoint: ENDPOINT, headers: {} }), ...selector })).toThrow(/OMEGA_BROWSER_ATTACH_ONLY/);
  });
  it.each(["miss", "throw", "transport"])("refuses %s without launching or downgrading", async mode => {
    const launch = vi.spyOn(chromium, "launch").mockRejectedValue(new Error("unexpected launch"));
    vi.spyOn(chromium, "connectOverCDP").mockRejectedValue(leakedError());
    const p = make({ attachOnly: true, workspaceBinding: { workspaceId: "a" }, trustedAttachResolver: async () => {
      if (mode === "throw") throw leakedError();
      return mode === "miss" ? undefined : { cdpEndpoint: ENDPOINT, headers: { Authorization: HEADER } };
    } });
    const error = await outcome(p.listTabs()); expect(errorText(error)).toContain("OMEGA_BROWSER_ATTACH_ONLY"); clean(errorText(error)); expect(launch).not.toHaveBeenCalled();
  });
  it("uses fresh resolver headers on every failed attach rather than caching", async () => {
    const launch = vi.spyOn(chromium, "launch").mockRejectedValue(new Error("unexpected launch"));
    const connect = vi.spyOn(chromium, "connectOverCDP").mockRejectedValue(leakedError());
    let generation = 0;
    const resolver = vi.fn(async () => ({ cdpEndpoint: ENDPOINT, headers: { Authorization: `synthetic-${++generation}` } }));
    const p = make({ attachOnly: true, trustedAttachResolver: resolver });
    await outcome(p.listTabs()); await outcome(p.listTabs());
    expect(resolver).toHaveBeenCalledTimes(2); expect(connect).toHaveBeenNthCalledWith(1, ENDPOINT, expect.objectContaining({ headers: { Authorization: "synthetic-1" } }));
    expect(connect).toHaveBeenNthCalledWith(2, ENDPOINT, expect.objectContaining({ headers: { Authorization: "synthetic-2" } })); expect(launch).not.toHaveBeenCalled();
  });
  it("refuses protocol logging before resolving or attaching", () => {
    const old = process.env.DEBUG; process.env.DEBUG = "pw:protocol";
    try { expect(() => make({ attachOnly: true, trustedAttachResolver: async () => undefined })).toThrow(/OMEGA_BROWSER_ATTACH_ONLY/); }
    finally { if (old === undefined) delete process.env.DEBUG; else process.env.DEBUG = old; }
  });
});

describe("P1B schema-only templates", () => {
  it("exports exact ordered metadata without a drivable provider or resource effects", async () => {
    const reference = api.createBrowserToolsForProvider(make());
    const launch = vi.spyOn(chromium, "launch"); const connect = vi.spyOn(chromium, "connectOverCDP");
    const startProxy = vi.spyOn(proxy, "startBrowserOriginPolicyProxy"); const acquire = vi.spyOn(scope, "acquireCdpEndpointScope");
    const schemaFactory = (api as unknown as { createBrowserToolSchemaTemplates?: () => ToolDefinition[] }).createBrowserToolSchemaTemplates;
    expect(schemaFactory).toBeTypeOf("function");
    if (!schemaFactory) return;
    const templates = schemaFactory();
    const metadata = (tools: ToolDefinition[]) => tools.map(({ execute: _execute, ...rest }) => rest);
    expect(metadata(templates)).toEqual(metadata(reference));
    const messages = new Set<string>();
    for (const t of templates) {
      const error = await outcome(Promise.resolve().then(() => t.execute({ url: ENDPOINT, text: HEADER }, {} as ToolExecutionContext)));
      expect(error).toBeInstanceOf(Error); expect(errorText(error)).toContain("OMEGA_BROWSER_SCHEMA_ONLY"); clean(errorText(error)); messages.add((error as Error).message);
    }
    expect(messages.size).toBe(1);
    for (const spy of [launch, connect, startProxy, acquire]) expect(spy).not.toHaveBeenCalled();
  });
});

describe("P1B separate launch isolation (fake process/context fixture; not live Chromium)", () => {
  it("allocates separate launches and contexts with no A cookie, storage or history in B", async () => {
    const a = fakeBrowser(); const b = fakeBrowser();
    const launch = vi.spyOn(chromium, "launch").mockResolvedValueOnce(a.browser as unknown as Browser).mockResolvedValueOnce(b.browser as unknown as Browser);
    const pa = make({ workspaceBinding: { workspaceId: "a" } }); const pb = make({ workspaceBinding: { workspaceId: "b" } });
    await pa.listTabs(); a.cookies.push({ name: "marker", value: "A" }); a.localStorage.set("marker", "A"); a.history.push("/a-only");
    await pb.listTabs(); expect(launch).toHaveBeenCalledTimes(2); expect(a.browser.newContext).toHaveBeenCalledTimes(1); expect(b.browser.newContext).toHaveBeenCalledTimes(1);
    expect(a.browser).not.toBe(b.browser); expect(a.context).not.toBe(b.context);
    expect(await b.context.cookies()).toEqual([]); expect(b.localStorage.has("marker")).toBe(false); expect(b.history).toEqual([]);
  });
});


describe("P1B publication boundaries and attach controls", () => {
  it("drops native evidence captured across a complete takeover window", async () => {
    const p = make(); const f = installPage(p); p.bindSession("session"); Object.assign(p, { pageSessionId: "session" });
    const shot = deferred<Buffer>(); const entered = deferred<void>();
    f.page.screenshot.mockImplementation(() => { entered.resolve(); return shot.promise; });
    const finished = outcome(p.captureNativeEvidence());
    await entered.promise; p.lockAgentInput(); p.unlockAgentInput(); shot.resolve(PNG);
    expect(errorText(await finished)).toContain("OMEGA_BROWSER_OBSERVATION_SUSPENDED");
  });
  it.each([
    ["browser_open", "open"], ["browser_click", "click"], ["browser_type", "type"],
    ["browser_fill_form", "fillForm"], ["browser_snapshot", "snapshot"], ["browser_scroll", "scroll"],
    ["browser_press_key", "pressKey"], ["browser_hover", "hover"], ["browser_select", "selectOption"],
    ["browser_wait", "waitFor"], ["browser_navigate", "navigate"],
  ] as const)("fences %s media and JSON after its provider await", async (name, method) => {
    const p = make(); const finished = deferred<api.OmegaBrowserToolResult>();
    vi.spyOn(p, method).mockImplementation(() => finished.promise);
    const emitMedia = vi.fn(() => ({ accepted: true }));
    const result = outcome(Promise.resolve(tool(p, name).execute({}, { emitMedia } as unknown as ToolExecutionContext)));
    p.lockAgentInput(); p.unlockAgentInput();
    finished.resolve({ protocol: api.OMEGA_BROWSER_TOOL_RESULT_PROTOCOL, providerId: "fixture", action: "snapshot", url: "http://127.0.0.1/fixture", title: "fixture", textPreview: "", screenshot: PNG.toString("base64"), screenshotMimeType: "image/png" } as api.OmegaBrowserToolResult);
    expect(errorText(await result)).toContain("OMEGA_BROWSER_OBSERVATION_SUSPENDED"); expect(emitMedia).not.toHaveBeenCalled();
  });
  it("attaches successfully through the trusted resolver and adopts the existing context", async () => {
    const f = fakeBrowser(); const connect = vi.spyOn(chromium, "connectOverCDP").mockResolvedValue(f.browser as unknown as Browser);
    const launch = vi.spyOn(chromium, "launch").mockRejectedValue(new Error("unexpected launch"));
    const resolver = vi.fn(async () => ({ cdpEndpoint: ENDPOINT, headers: { Authorization: HEADER } }));
    const p = make({ attachOnly: true, trustedAttachResolver: resolver });
    const error = await outcome(p.listTabs());
    expect(launch).not.toHaveBeenCalled(); expect(error).toBeUndefined(); expect(connect).toHaveBeenCalledTimes(1);
    expect(f.browser.newContext).not.toHaveBeenCalled(); expect(p.hasPage()).toBe(true);
    await p.listTabs(); expect(resolver).toHaveBeenCalledTimes(1);
  });
});


describe("P1B constructor authority and permission metadata", () => {
  it("refuses already-enabled Playwright diagnostics after DEBUG was removed", () => {
    const localRequire = createRequire(import.meta.url);
    const fromPlaywright = createRequire(localRequire.resolve("playwright/package.json"));
    const { debug } = fromPlaywright("playwright-core/lib/utilsBundle") as { debug: { namespaces?: string; enable(namespaces: string): void } };
    const previous = debug.namespaces; const previousEnv = process.env.DEBUG;
    debug.enable("pw:protocol"); delete process.env.DEBUG;
    try { expect(() => make({ attachOnly: true, trustedAttachResolver: async () => undefined })).toThrow(/OMEGA_BROWSER_ATTACH_ONLY/); }
    finally { debug.enable(previous ?? ""); if (previousEnv === undefined) delete process.env.DEBUG; else process.env.DEBUG = previousEnv; }
  });
  it("preserves guarded schema metadata but every template still refuses with the same fixed error", async () => {
    const options = { permissionController: new PermissionController(new InMemoryPermissionStore()) };
    const schemaFactory = (api as unknown as { createBrowserToolSchemaTemplates?: (options: Pick<api.OmegaBrowserToolsProviderOptions, "permissionController" | "permissionEnforcement">) => ToolDefinition[] }).createBrowserToolSchemaTemplates;
    expect(schemaFactory).toBeTypeOf("function"); if (!schemaFactory) return;
    const templates = schemaFactory(options);
    const reference = api.createBrowserToolsForProvider(make(), options);
    const metadata = (tools: ToolDefinition[]) => tools.map(({ execute: _execute, ...rest }) => rest);
    expect(metadata(templates)).toEqual(metadata(reference));
    const messages = new Set<string>();
    for (const t of templates) {
      const error = await outcome(Promise.resolve().then(() => t.execute({ url: ENDPOINT }, {} as ToolExecutionContext)));
      expect(errorText(error)).toContain("OMEGA_BROWSER_SCHEMA_ONLY"); clean(errorText(error)); messages.add((error as Error).message);
    }
    expect(messages.size).toBe(1);
  });
});

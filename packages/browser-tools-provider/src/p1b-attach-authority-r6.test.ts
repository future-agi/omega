import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chromium, type Browser } from "playwright";
import * as api from "./index.js";
import { CDP_ENDPOINT_LOCK_DIRECTORY, cdpEndpointKey, heldCdpEndpointKeys } from "./cdp-endpoint-scope.js";
import { cdpEndpointLockPath } from "./cdp-endpoint-lockfile.js";

const directories: string[] = [];
const providers: api.OmegaPlaywrightBrowserToolsProvider[] = [];
const directory = () => { const d = mkdtempSync(join(tmpdir(), "p1b-r6-")); directories.push(d); return d; };
const make = (options: api.OmegaBrowserToolsProviderOptions) => {
  const provider = api.createOmegaPlaywrightBrowserToolsProvider({ screenshot: false, stateDirectory: directory(), ...options });
  providers.push(provider);
  return provider;
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  // The losing connection is deliberately unused when admission is coalesced.
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}
const turn = () => new Promise<void>(resolve => setImmediate(resolve));
const outcome = (promise: Promise<unknown>) => promise.then(value => ({ ok: true, value }), error => ({ ok: false, error }));
function fakeBrowser() {
  const locator = {
    innerText: async () => "fixture", ariaSnapshot: async () => "- document", count: async () => 1,
    click: async () => undefined, fill: async () => undefined, hover: async () => undefined,
    selectOption: async () => [], waitFor: async () => undefined, scrollIntoViewIfNeeded: async () => undefined,
    isVisible: async () => true, isEnabled: async () => true,
    filter: () => locator, first: () => locator, nth: () => locator,
  };
  const page = Object.assign(new EventEmitter(), {
    url: () => "http://127.0.0.1/fixture", title: async () => "fixture", isClosed: () => false,
    locator: () => locator, getByLabel: () => locator, getByRole: () => locator, getByText: () => locator,
    evaluate: vi.fn(async () => ({ items: [], total: 0, truncated: false, visibleTotal: 0, visibleTruncated: false })),
    keyboard: { press: async () => undefined }, mouse: { click: async () => undefined, wheel: async () => undefined },
    bringToFront: async () => undefined, mainFrame: () => ({}), goto: async () => null,
    goBack: async () => null, goForward: async () => null, reload: async () => null,
    waitForTimeout: async () => { throw new Error("fixture action boundary"); }, waitForLoadState: async () => undefined,
  });
  const context = Object.assign(new EventEmitter(), {
    pages: () => [page], newPage: async () => page,
    storageState: vi.fn(async () => ({ cookies: [], origins: [] })),
    addInitScript: async () => undefined, close: async () => undefined,
    newCDPSession: async () => ({ send: async () => ({ targetInfo: { targetId: "fixture" } }), detach: async () => undefined }),
  });
  const browser = Object.assign(new EventEmitter(), {
    contexts: () => [context], newContext: vi.fn(async () => context),
    close: vi.fn(async () => undefined), isConnected: () => true, version: () => "140.0",
  });
  return { browser, context, page };
}
type Path = "direct" | "container" | "persistent" | "trusted";
function options(path: Path, endpoint: string): api.OmegaBrowserToolsProviderOptions {
  if (path === "trusted") return { attachOnly: true, trustedAttachResolver: async () => ({ cdpEndpoint: endpoint, headers: {} }) };
  if (path === "container") return { containerResolver: {
    resolve: async () => ({ cdpEndpoint: endpoint, vncEndpoint: { host: "127.0.0.1", cdpPort: 1234, novncPort: 1235 } }),
    peek: () => undefined,
  } };
  return { cdpEndpoint: endpoint, ...(path === "persistent" ? { persistentCdpSession: { sessionId: "session" } } : {}) };
}
function lockHeld(directory: string, endpoint: string): boolean {
  const file = cdpEndpointLockPath(join(directory, CDP_ENDPOINT_LOCK_DIRECTORY), cdpEndpointKey(endpoint));
  if (!existsSync(file)) return false;
  const lock = JSON.parse(readFileSync(file, "utf8")) as { holders?: { pid: number }[] };
  return lock.holders?.some(holder => holder.pid === process.pid) === true;
}
afterEach(async () => {
  for (const provider of providers.splice(0)) await provider.close().catch(() => undefined);
  vi.restoreAllMocks();
  for (const d of directories.splice(0)) rmSync(d, { recursive: true, force: true });
});

// All 26 public materialization entries in ATTACH-ENTRY-CENSUS-r6.json.
// Action failures after adoption are independent of the attachment/lease assertions.
const entries: ((provider: api.OmegaPlaywrightBrowserToolsProvider) => Promise<unknown>)[] = [
  p => p.listTabs(), p => p.openTab(), p => p.activateTab("missing"), p => p.closeTab("missing"),
  p => p.navigateActiveTab("http://127.0.0.1/fixture"), p => p.tabBack(), p => p.tabForward(), p => p.tabReload(), p => p.tabStop(),
  p => p.open({ url: "http://127.0.0.1/fixture" }), p => p.snapshot(), p => p.click({ selector: "button" }),
  p => p.type({ selector: "input", text: "fixture" }), p => p.fillForm({ fields: [{ selector: "input", type: "text", value: "fixture" }] }),
  p => p.scroll({ direction: "down" }), p => p.pressKey({ key: "Enter" }), p => p.hover({ selector: "button" }),
  p => p.selectOption({ selector: "select", value: "fixture" }), p => p.waitFor({ ms: 0 }), p => p.navigate({ direction: "back" }),
  p => p.domQuery({ selector: "div" }), p => p.siteLinks({}),
  p => p.readRecord({ href: "http://127.0.0.1/fixture", fields: ["fixture"] }),
  p => p.aggregateTable({ operation: "count", groupByColumn: 0, scope: "current_page" }), p => p.interactionRecoveryContext(),
  p => p.storageState(),
];

const endpointForCase = () => `ws://127.0.0.1:1234/${randomBytes(32).toString("hex")}/devtools/browser/fixture`;
const allPairs = entries.flatMap((first, i) => entries.map((second, j) => ({ id: `SEC-R6-001-${i}-${j}`, first, second })));
// The attempted second transport must never remove the adopted client's lease, even if it rejects later.
// At the fixed revision it is not admitted; rejecting its deliberately unused promise is harmless.
describe("P1B-R6", () => {
  it.each(allPairs)("$id", async ({ first: enterFirst, second: enterSecond }) => {
    const endpoint = endpointForCase(); const stateDirectory = directory(); const f = fakeBrowser();
    const first = deferred<Browser>(); const losing = deferred<Browser>(); const entered = deferred<void>();
    const connect = vi.spyOn(chromium, "connectOverCDP")
      .mockImplementationOnce(() => { entered.resolve(); return first.promise; })
      .mockImplementationOnce(() => losing.promise).mockResolvedValue(f.browser as unknown as Browser);
    const a = make({ ...options("container", endpoint), stateDirectory, workspaceBinding: { workspaceId: "a" } });
    const b = make({ cdpEndpoint: endpoint, stateDirectory, workspaceBinding: { workspaceId: "b" } });
    a.bindSession("session");
    const one = outcome(enterFirst(a)); const two = outcome(enterSecond(a));
    await entered.promise; await turn(); first.resolve(f.browser as unknown as Browser);
    await one; const adopted = a.canScreencast();
    losing.reject(new Error("ECONNREFUSED")); await two;
    const heldInMemory = heldCdpEndpointKeys().includes(cdpEndpointKey(endpoint));
    const heldOnDisk = lockHeld(stateDirectory, endpoint); const calls = connect.mock.calls.length;
    connect.mockReset().mockResolvedValue(f.browser as unknown as Browser);
    const before = await outcome(b.listTabs());
    await b.close(); await a.close();
    const released = !heldCdpEndpointKeys().includes(cdpEndpointKey(endpoint)) && !lockHeld(stateDirectory, endpoint);
    const after = await outcome(b.listTabs());
    expect(adopted, "R6 adoption witness").toBe(true);
    expect(heldInMemory, "R6 in-process lease retained").toBe(true);
    expect(heldOnDisk, "R6 lockfile lease retained").toBe(true);
    expect(!before.ok, "R6 foreign workspace refused").toBe(true);
    expect(released && after.ok, "R6 close releases admission").toBe(true);
    expect(calls === 1, "R6 cold attaches coalesced").toBe(true);
  });
});

type DynamicPath = "container" | "resolver-miss" | "storage-only";
const dynamicPaths: DynamicPath[] = ["container", "resolver-miss", "storage-only"];
function dynamicOptions(path: DynamicPath, endpoint: string): api.OmegaBrowserToolsProviderOptions {
  if (path === "container") return options("container", endpoint);
  if (path === "resolver-miss") return { containerResolver: { resolve: async () => undefined, peek: () => undefined } };
  return { resolveInjectedStorageState: async () => undefined };
}
const fallbackPairs = dynamicPaths.slice(1).flatMap((path, n) => entries.flatMap((enter, i) => [0, 1].map(order => ({
  id: `SEC-R6-002-${n}-${i}-${order}`, path, enter, order,
}))));
describe("P1B-R6-FALLBACK", () => {
  it.each(fallbackPairs)("$id", async ({ path, enter, order }) => {
    const f = fakeBrowser(); const first = deferred<Browser>(); const losing = deferred<Browser>(); const entered = deferred<void>();
    const launch = vi.spyOn(chromium, "launch")
      .mockImplementationOnce(() => { entered.resolve(); return first.promise; })
      .mockImplementationOnce(() => losing.promise).mockResolvedValue(f.browser as unknown as Browser);
    const connect = vi.spyOn(chromium, "connectOverCDP").mockRejectedValue(new Error("fixture transport boundary"));
    const a = make(dynamicOptions(path, endpointForCase())); a.bindSession("session");
    const one = outcome(order === 0 ? a.storageState() : enter(a));
    const two = outcome(order === 0 ? enter(a) : a.storageState());
    await entered.promise; await turn(); first.resolve(f.browser as unknown as Browser);
    await one; const adopted = a.canScreencast(); losing.reject(new Error("fixture launch boundary")); await two;
    const calls = launch.mock.calls.length; const state = await outcome(a.storageState());
    await a.close();
    expect(adopted && state.ok, "R6 fallback adoption witness").toBe(true);
    expect(calls === 1, "R6 fallback launches coalesced").toBe(true);
    expect(connect.mock.calls.length === 0, "R6 fallback selection preserved").toBe(true);
    expect(f.browser.close.mock.calls.length === 1, "R6 fallback client drained").toBe(true);
  });
});

const closeCases = dynamicPaths.flatMap((path, n) => entries.map((enter, i) => ({ id: `SEC-R6-003-${n}-${i}`, path, enter })));
describe("P1B-R6-CLOSE", () => {
  it.each(closeCases)("$id", async ({ path, enter }) => {
    const endpoint = endpointForCase(); const stateDirectory = directory(); const f = fakeBrowser();
    const pending = deferred<Browser>(); const entered = deferred<void>();
    const connect = vi.spyOn(chromium, "connectOverCDP").mockResolvedValue(f.browser as unknown as Browser);
    const launch = vi.spyOn(chromium, "launch").mockResolvedValue(f.browser as unknown as Browser);
    const transport = path === "container" ? connect : launch;
    transport.mockImplementationOnce(() => { entered.resolve(); return pending.promise; });
    const a = make({ ...dynamicOptions(path, endpoint), stateDirectory, workspaceBinding: { workspaceId: "a" } }); a.bindSession("session");
    const initial = outcome(enter(a)); await entered.promise;
    let closed = false; const closing = a.close().then(() => { closed = true; });
    const concurrentClose = a.close(); await turn(); const waited = !closed;
    let stateRefused = false; let tabsRefused = false;
    const duringState = outcome(a.storageState()).then(result => { stateRefused = !result.ok; });
    const duringTabs = outcome(a.listTabs()).then(result => { tabsRefused = !result.ok; });
    await turn(); const refusedBeforeResolution = stateRefused && tabsRefused;
    pending.resolve(f.browser as unknown as Browser);
    await Promise.all([initial, duringState, duringTabs, closing, concurrentClose]);
    const clean = !heldCdpEndpointKeys().includes(cdpEndpointKey(endpoint)) && !lockHeld(stateDirectory, endpoint);
    const calls = transport.mock.calls.length;
    const b = make({ cdpEndpoint: endpoint, stateDirectory, workspaceBinding: { workspaceId: "b" } });
    const admitted = await outcome(b.listTabs());
    expect(waited, "R6 close waits for pending attachment").toBe(true);
    expect(refusedBeforeResolution, "R6 close blocks every new admission").toBe(true);
    expect(clean && !a.canScreencast(), "R6 close leaves no client or lease").toBe(true);
    expect(calls === 1 && f.browser.close.mock.calls.length === 1, "R6 close drains one admitted client").toBe(true);
    expect(admitted.ok, "R6 foreign workspace admitted after close").toBe(true);
  });
});

describe("P1B-R6-LEASE", () => {
  it.each((["direct", "container", "persistent", "trusted"] as Path[]).map((path, n) => ({ id: `SEC-R6-004-${n}`, path })))("$id", async ({ path }) => {
    const endpoint = endpointForCase(); const stateDirectory = directory(); const f = fakeBrowser();
    vi.spyOn(chromium, "connectOverCDP").mockResolvedValue(f.browser as unknown as Browser);
    const a = make({ ...options(path, endpoint), stateDirectory, workspaceBinding: { workspaceId: "a" } }); a.bindSession("session");
    const adopted = await outcome(a.listTabs());
    const registry = (globalThis as unknown as Record<symbol, Map<string, { holders: Set<object> }>>)[Symbol.for("@omega/browser-tools-provider/cdp-endpoint-scopes")];
    const holders = registry?.get(cdpEndpointKey(endpoint))?.holders;
    const attemptOwned = holders?.size === 1 && !holders.has(a);
    await a.close();
    expect(adopted.ok, "R6 lease adoption witness").toBe(true);
    expect(attemptOwned, "R6 lease belongs to connection attempt").toBe(true);
    expect(!heldCdpEndpointKeys().includes(cdpEndpointKey(endpoint)) && !lockHeld(stateDirectory, endpoint), "R6 attempt lease released").toBe(true);
  });
});

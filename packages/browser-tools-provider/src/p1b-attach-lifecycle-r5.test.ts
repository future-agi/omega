import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chromium, type Browser } from "playwright";
import type { ToolExecutionContext } from "@omega/core";
import * as api from "./index.js";
import { CDP_ENDPOINT_LOCK_DIRECTORY, cdpEndpointKey, heldCdpEndpointKeys } from "./cdp-endpoint-scope.js";
import { cdpEndpointLockPath } from "./cdp-endpoint-lockfile.js";

const directories: string[] = [];
const providers: api.OmegaPlaywrightBrowserToolsProvider[] = [];
const directory = () => { const d = mkdtempSync(join(tmpdir(), "p1b-r5-")); directories.push(d); return d; };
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

// Every public cold getPage caller, including aggregateTable's stable-snapshot route.
// Later action/result semantics are out of scope: listTabs is the successful adoption witness.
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
];
const paths: Path[] = ["direct", "container", "persistent", "trusted"];
const cases = paths.flatMap((path, pathId) => entries.map((enter, entryId) => ({ id: `SEC-R5-001-${pathId}-${entryId}`, path, enter })));
describe("P1B-R5", () => {
  it.each(cases)("$id", async ({ path, enter }) => {
    const endpoint = `ws://127.0.0.1:1234/${randomBytes(32).toString("hex")}/devtools/browser/fixture`;
    const stateDirectory = directory(); const f = fakeBrowser();
    const first = deferred<Browser>(); const losing = deferred<Browser>(); const entered = deferred<void>();
    const connect = vi.spyOn(chromium, "connectOverCDP")
      .mockImplementationOnce(() => { entered.resolve(); return first.promise; })
      .mockImplementationOnce(() => losing.promise)
      .mockResolvedValue(f.browser as unknown as Browser);
    const a = make({ ...options(path, endpoint), stateDirectory, workspaceBinding: { workspaceId: "a" } });
    const b = make({ cdpEndpoint: endpoint, stateDirectory, workspaceBinding: { workspaceId: "b" } });
    a.bindSession("session");
    const one = outcome(a.listTabs()); const two = outcome(enter(a));
    await entered.promise; await turn();
    first.resolve(f.browser as unknown as Browser);
    const adopted = await one;
    // On the old direct/container code the second cold attach is still pending here.
    losing.reject(new Error("ECONNREFUSED"));
    await two;
    const heldInMemory = heldCdpEndpointKeys().includes(cdpEndpointKey(endpoint));
    const heldOnDisk = lockHeld(stateDirectory, endpoint);
    const calls = connect.mock.calls.length;
    connect.mockReset().mockResolvedValue(f.browser as unknown as Browser);
    const beforeClose = await outcome(b.listTabs());
    await b.close(); await a.close();
    const released = !heldCdpEndpointKeys().includes(cdpEndpointKey(endpoint)) && !lockHeld(stateDirectory, endpoint);
    const afterClose = await outcome(b.listTabs());
    expect(adopted.ok, "R5 adoption witness").toBe(true);
    expect(heldInMemory, "R5 in-process lease retained").toBe(true);
    expect(heldOnDisk, "R5 lockfile lease retained").toBe(true);
    expect(!beforeClose.ok, "R5 foreign workspace refused").toBe(true);
    expect(released && afterClose.ok, "R5 close releases admission").toBe(true);
    expect(calls === 1, "R5 cold attaches coalesced").toBe(true);
  });

  it.each(paths.map((path, n) => ({ id: `SEC-R5-002-${n}`, path })))("$id", async ({ path }) => {
    const endpoint = `ws://127.0.0.1:1234/${randomBytes(32).toString("hex")}/devtools/browser/fixture`;
    const stateDirectory = directory(); const f = fakeBrowser();
    const pending = deferred<Browser>(); const entered = deferred<void>();
    vi.spyOn(chromium, "connectOverCDP").mockImplementationOnce(() => { entered.resolve(); return pending.promise; })
      .mockResolvedValue(f.browser as unknown as Browser);
    const a = make({ ...options(path, endpoint), stateDirectory, workspaceBinding: { workspaceId: "a" } }); a.bindSession("session");
    const first = outcome(a.listTabs()); await entered.promise;
    let closed = false;
    const closing = a.close().then(() => { closed = true; });
    await turn(); const waited = !closed;
    const during = outcome(a.listTabs()); await turn();
    pending.resolve(f.browser as unknown as Browser);
    await Promise.all([first, during, closing]);
    const clean = !heldCdpEndpointKeys().includes(cdpEndpointKey(endpoint)) && !lockHeld(stateDirectory, endpoint);
    const b = make({ cdpEndpoint: endpoint, stateDirectory, workspaceBinding: { workspaceId: "b" } });
    const admitted = await outcome(b.listTabs());
    expect(waited, "R5 close waits for pending attachment").toBe(true);
    expect(clean && f.browser.close.mock.calls.length > 0, "R5 late client is disconnected").toBe(true);
    expect(admitted.ok, "R5 foreign workspace admitted after close").toBe(true);
  });
});

const reasonCases = [
  { diagnostic: "connect ECONNREFUSED", reason: "CONNECTION_REFUSED" },
  { diagnostic: "Unexpected server response: 401 Unauthorized", reason: "UPGRADE_REJECTED" },
  { diagnostic: "Unexpected server response: 403 Forbidden", reason: "UPGRADE_REJECTED" },
  { diagnostic: "Unexpected server response: 502 Bad Gateway", reason: "UPGRADE_REJECTED" },
  { diagnostic: "write EPROTO: SSL routines:ssl3_read_bytes:tlsv1 alert handshake failure", reason: "TLS_HANDSHAKE_FAILED" },
  { diagnostic: "transport stopped", reason: "UNKNOWN" },
];
function errorText(error: unknown): string {
  const seen = new Set<unknown>(); const parts: string[] = [];
  while (error && !seen.has(error)) {
    seen.add(error);
    if (!(error instanceof Error)) { parts.push(String(error)); break; }
    parts.push(error.name, error.message, error.stack ?? "", JSON.stringify(error)); error = error.cause;
  }
  return parts.join("\n");
}
describe("P1B-R5-OP", () => {
  it.each((["direct", "persistent", "container"] as Path[]).flatMap((path, n) => reasonCases.map((sample, m) => ({ id: `OP-R5-001-${n}-${m}`, path, ...sample }))))("$id", async ({ path, diagnostic, reason }) => {
    const sentinel = randomBytes(32).toString("hex"); const header = randomBytes(32).toString("hex");
    const endpoint = `ws://127.0.0.1:1234/${sentinel}/devtools/browser/fixture`;
    const raw = new Error(`browserType.connectOverCDP: ${diagnostic}\nCall log:\n  - <ws connecting> ${endpoint} ${header}`, { cause: new Error(endpoint + header) });
    raw.stack = `${raw.message}\n  at ${endpoint}`;
    const logged: unknown[][] = [];
    for (const key of Object.getOwnPropertyNames(console)) {
      if (typeof (console as unknown as Record<string, unknown>)[key] === "function") {
        vi.spyOn(console, key as "log").mockImplementation((...args: unknown[]) => { logged.push(args); });
      }
    }
    vi.spyOn(chromium, "connectOverCDP").mockRejectedValue(raw);
    const p = make(options(path, endpoint)); p.bindSession("session");
    const events: unknown[] = []; p.onDisconnect(() => events.push("disconnect")); p.subscribeTabs(tabs => events.push(tabs));
    const result = await outcome(p.listTabs());
    const tool = api.createBrowserToolsForProvider(p).find(t => t.name === "browser_snapshot")!;
    const toolResult = await outcome(Promise.resolve(tool.execute({}, {} as ToolExecutionContext)));
    const error = "error" in result ? result.error : undefined;
    const toolError = "error" in toolResult ? toolResult.error : undefined;
    const all = errorText(error) + errorText(toolError) + JSON.stringify(logged) + JSON.stringify(events);
    const clean = [sentinel, endpoint, header, "Call log:"].every(needle => !all.includes(needle));
    expect(clean, "R5 sanitized sinks").toBe(true);
    expect(error instanceof Error && error.message === "[OMEGA_BROWSER_CDP_ATTACH_FAILED] Browser CDP attachment failed.", "R5 unchanged fixed message").toBe(true);
    expect(error instanceof Error && error.cause instanceof Error && error.cause.name === "Error" && error.cause.message === "CDP transport failed.", "R5 unchanged fixed cause").toBe(true);
    expect((error as { reason?: unknown } | undefined)?.reason === reason, "R5 allowlisted reason").toBe(true);
    expect((toolError as { reason?: unknown } | undefined)?.reason === reason, "R5 tool reason").toBe(true);
  });
});

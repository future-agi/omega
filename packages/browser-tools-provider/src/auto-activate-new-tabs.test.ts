// A new tab or popup becomes the current page by default, as a desktop browser does. The opt-out
// (`autoActivateNewTabs: false`) keeps new tabs in the background unless a take-over is streaming. Either way
// a new tab outside the session's allowed origins does not become current, and a page that was already open
// when the provider adopted the context is not a new tab.

import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHROMIUM_ATTACH_PROXY_ARGUMENTS } from "./attached-chromium-boundary.js";
import { CHROMIUM_WEBRTC_ARGUMENTS } from "./webrtc-boundary.js";
import {
  createOmegaPlaywrightBrowserToolsProvider,
  type OmegaBrowserToolsProviderOptions,
  type OmegaPlaywrightBrowserToolsProvider,
} from "./index.js";

interface NewTabPolicy {
  shouldActivateNewTab(page: Page): boolean;
}

function provider(options: OmegaBrowserToolsProviderOptions = {}): NewTabPolicy & Record<string, unknown> {
  return createOmegaPlaywrightBrowserToolsProvider({ screenshot: false, ...options }) as unknown as NewTabPolicy & Record<string, unknown>;
}

/** A provider with one agent action in flight, as while a click runs. */
function duringAction(options: OmegaBrowserToolsProviderOptions = {}) {
  const acting = provider(options);
  Object.assign(acting, { actionsInFlight: 1 });
  return acting;
}

function page(url: string): Page {
  return { url: () => url } as unknown as Page;
}

describe("autoActivateNewTabs", () => {
  it("is on by default: a tab or popup opened by an agent action becomes the current page", () => {
    expect(duringAction().shouldActivateNewTab(page("https://example.test/login"))).toBe(true);
    expect(duringAction().shouldActivateNewTab(page("about:blank"))).toBe(true);
  });

  it("a popup that opens on its own, with no action in flight, does not take over the agent's next action", () => {
    expect(provider().shouldActivateNewTab(page("https://ads.example.test/popup"))).toBe(false);
    expect(provider({ autoActivateNewTabs: true }).shouldActivateNewTab(page("about:blank"))).toBe(false);
  });

  it("an explicit true behaves like the default", () => {
    expect(duringAction({ autoActivateNewTabs: true }).shouldActivateNewTab(page("https://example.test/"))).toBe(true);
  });

  it("opt-out with false: a new tab stays in the background, even during an action", () => {
    expect(duringAction({ autoActivateNewTabs: false }).shouldActivateNewTab(page("https://example.test/login"))).toBe(false);
  });

  it("opt-out with false still follows a new tab while a take-over is streaming", () => {
    const optedOut = provider({ autoActivateNewTabs: false });
    Object.assign(optedOut, { takeoverChannel: { active: true } });
    expect(optedOut.shouldActivateNewTab(page("https://accounts.example.test/signin"))).toBe(true);
  });

  it("a streaming take-over follows a sign-in popup outside allowedOrigins and with no action in flight", () => {
    const bounded = provider({ allowedOrigins: ["https://allowed.test"] });
    Object.assign(bounded, { takeoverChannel: { active: true } });
    expect(bounded.shouldActivateNewTab(page("https://denied.test/signin"))).toBe(true);
  });

  it("keeps the origin check: a new tab outside allowedOrigins does not become current", () => {
    const bounded = duringAction({ allowedOrigins: ["https://allowed.test"] });
    expect(bounded.shouldActivateNewTab(page("https://denied.test/popup"))).toBe(false);
    expect(bounded.shouldActivateNewTab(page("https://allowed.test/popup"))).toBe(true);
    expect(bounded.shouldActivateNewTab(page("about:blank"))).toBe(true);
  });

  it("a page already open when the context was adopted is not a new tab", () => {
    const adopting = duringAction();
    const existing = page("https://example.test/second");
    Object.assign(adopting, { pagesPresentAtAttach: new WeakSet([existing]) });
    expect(adopting.shouldActivateNewTab(existing)).toBe(false);
    expect(adopting.shouldActivateNewTab(page("https://example.test/popup"))).toBe(true);
  });

  it("a page adopted with the context is not followed even while a take-over is streaming", () => {
    const adopting = provider();
    const existing = page("https://example.test/second");
    Object.assign(adopting, { pagesPresentAtAttach: new WeakSet([existing]), takeoverChannel: { active: true } });
    expect(adopting.shouldActivateNewTab(existing)).toBe(false);
  });
});

// The provider wires the rule into its tab model: attach over a faked CDP browser whose context already has
// two pages, then let the page open a popup.
let onMouseClick: () => void = () => undefined;
function fakePage(url: string) {
  const locator = {
    innerText: async () => "fixture", ariaSnapshot: async () => "- document", count: async () => 1,
    filter: () => locator, first: () => locator, nth: () => locator, waitFor: async () => undefined,
  };
  const page = Object.assign(new EventEmitter(), {
    url: () => url, title: async () => url, isClosed: () => false,
    locator: () => locator, getByLabel: () => locator, getByRole: () => locator, getByText: () => locator,
    evaluate: async () => "", mainFrame: () => ({}), bringToFront: async () => undefined,
    mouse: { click: async () => { onMouseClick(); } },
    goto: async () => null, waitForLoadState: async () => undefined, waitForTimeout: async () => undefined,
    close: async () => { page.emit("close"); },
  });
  return page;
}

function fakeCdpBrowser(existing: string[]) {
  const pages = existing.map(fakePage);
  const context = Object.assign(new EventEmitter(), {
    pages: () => pages, newPage: async () => { const p = fakePage("about:blank"); pages.push(p); context.emit("page", p); return p; },
    addInitScript: async () => undefined, close: async () => undefined, route: async () => undefined, unroute: async () => undefined, routeWebSocket: async () => undefined,
    newCDPSession: async () => ({ send: async () => ({}), detach: async () => undefined, on: () => undefined }),
    popup(url: string) { const p = fakePage(url); pages.push(p); context.emit("page", p); return p; },
  });
  const browser = Object.assign(new EventEmitter(), {
    newBrowserCDPSession: async () => ({ send: async (method: string) => { if (method === "Browser.getBrowserCommandLine") throw new Error("unreadable"); return {}; }, on: () => undefined, detach: async () => undefined }),
    contexts: () => [context], newContext: async () => context,
    close: async () => undefined, isConnected: () => true, version: () => "140.0",
  });
  return { browser, context };
}

const directories: string[] = [];
const providers: OmegaPlaywrightBrowserToolsProvider[] = [];
afterEach(async () => {
  onMouseClick = () => undefined;
  for (const p of providers.splice(0)) await p.close().catch(() => undefined);
  vi.restoreAllMocks();
  for (const d of directories.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function attached(options: OmegaBrowserToolsProviderOptions) {
  const fake = fakeCdpBrowser(["http://127.0.0.1/first", "http://127.0.0.1/second"]);
  vi.spyOn(chromium, "connectOverCDP").mockResolvedValue(fake.browser as unknown as Browser);
  const stateDirectory = mkdtempSync(join(tmpdir(), "auto-activate-"));
  directories.push(stateDirectory);
  const attachedProvider = createOmegaPlaywrightBrowserToolsProvider({
    screenshot: false, stateDirectory, launchArgsAttestation: () => [...CHROMIUM_WEBRTC_ARGUMENTS, ...CHROMIUM_ATTACH_PROXY_ARGUMENTS], cdpEndpoint: `ws://127.0.0.1:9/devtools/browser/${providers.length}-${String(options.autoActivateNewTabs)}`, ...options,
  });
  providers.push(attachedProvider);
  const before = await attachedProvider.listTabs();
  return { provider: attachedProvider, context: fake.context, before };
}

const activeUrl = (tabs: { url: string; active: boolean }[]) => tabs.find((tab) => tab.active)?.url;

describe("autoActivateNewTabs on an attached browser", () => {
  const click = (p: OmegaPlaywrightBrowserToolsProvider) => p.click({ x: 5, y: 5 });

  it("stays on the adopted first page, and a popup an action opens becomes current by default", async () => {
    const { provider: p, context, before } = await attached({});
    expect(before).toHaveLength(2);
    expect(activeUrl(before)).toBe("http://127.0.0.1/first");
    onMouseClick = () => { context.popup("http://127.0.0.1/popup"); };
    await click(p);
    const after = await p.listTabs();
    expect(activeUrl(after)).toBe("http://127.0.0.1/popup");
    expect(p.currentUrl()).toBe("http://127.0.0.1/popup");
  });

  it("a popup that opens on its own, outside any action, stays in the background", async () => {
    const { provider: p, context } = await attached({});
    context.popup("http://127.0.0.1/timer-popup");
    const after = await p.listTabs();
    expect(after).toHaveLength(3);
    expect(activeUrl(after)).toBe("http://127.0.0.1/first");
    expect(p.currentUrl()).toBe("http://127.0.0.1/first");
  });

  it("a click's result describes the popup it opened, even when the popup arrives just after the click returns", async () => {
    const { provider: p, context } = await attached({});
    onMouseClick = () => { setTimeout(() => context.popup("http://127.0.0.1/late-popup"), 30); };
    const result = await click(p);
    expect(JSON.stringify(result)).toContain("late-popup");
    expect(p.currentUrl()).toBe("http://127.0.0.1/late-popup");
  });

  it("with autoActivateNewTabs false, the popup stays in the background", async () => {
    const { provider: p, context } = await attached({ autoActivateNewTabs: false });
    onMouseClick = () => { context.popup("http://127.0.0.1/popup"); };
    await click(p);
    const after = await p.listTabs();
    expect(after).toHaveLength(3);
    expect(activeUrl(after)).toBe("http://127.0.0.1/first");
  });

  it("keeps the origin check through the public path: an action-opened popup outside allowedOrigins stays in the background", async () => {
    const { provider: p, context } = await attached({ allowedOrigins: ["http://127.0.0.1"] });
    onMouseClick = () => { context.popup("https://denied.test/popup"); };
    await click(p);
    const after = await p.listTabs();
    expect(after.map((tab) => tab.url)).not.toContain("https://denied.test/popup");
    expect(p.currentUrl()).toBe("http://127.0.0.1/first");
  });

  it("closing an action-opened popup hands the page back to the page that opened it", async () => {
    const { provider: p, context } = await attached({});
    let popup: ReturnType<typeof context.popup> | undefined;
    onMouseClick = () => { popup = context.popup("http://127.0.0.1/popup"); };
    await click(p);
    expect(p.currentUrl()).toBe("http://127.0.0.1/popup");
    await popup!.close();
    const after = await p.listTabs();
    expect(activeUrl(after)).toBe("http://127.0.0.1/first");
    expect(p.currentUrl()).toBe("http://127.0.0.1/first");
  });
});

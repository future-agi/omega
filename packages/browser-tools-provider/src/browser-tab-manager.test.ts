// V2.1 MULTI-TAB — the tab model unit-tested against a fake Playwright context + pages (deterministic, no
// real browser). Proves: the first page auto-activates; a popup (context 'page' event) appears in the strip
// and — per the activation policy — steals focus (firing onActiveChange so the screencast re-points);
// open/activate/close drive the active slot; closing the active tab activates a neighbor; navigate normalizes
// the url; and the strip reflects live url + cached title through onChange.

import { describe, expect, it } from "vitest";
import type { BrowserContext, Page } from "playwright";
import { BrowserTabManager, normalizeNavUrl, type BrowserTabDescriptor } from "./browser-tab-manager.js";

/** A fake Playwright page: sync url, async title, favicon-via-evaluate, a main frame, and the on/off event
 *  surface the manager subscribes to (close/domcontentloaded/load/request/framenavigated). A goto whose url
 *  contains "fail" rejects like a real net error so the nav-error path can be exercised. */
function fakePage(ctx: FakeContext, url: string, title: string): FakePage {
  const listeners = new Map<string, Set<(arg?: unknown) => void>>();
  const mainFrame = { id: "main" };
  const page: FakePage = {
    _url: url,
    _title: title,
    _favicon: "",
    _mainFrame: mainFrame,
    url() {
      return page._url;
    },
    async title() {
      return page._title;
    },
    mainFrame() {
      return page._mainFrame;
    },
    async evaluate() {
      // The manager's readFavicon reads the current document's icon; the fake returns the preset value.
      return page._favicon;
    },
    context() {
      return ctx as unknown as BrowserContext;
    },
    on(event: string, cb: (arg?: unknown) => void) {
      (listeners.get(event) ?? listeners.set(event, new Set()).get(event)!).add(cb);
      return page;
    },
    off(event: string, cb: (arg?: unknown) => void) {
      listeners.get(event)?.delete(cb);
      return page;
    },
    emit(event: string, arg?: unknown) {
      for (const cb of [...(listeners.get(event) ?? [])]) cb(arg);
    },
    /** Simulate a top-level navigation START (the manager flips the tab to loading). */
    startNav() {
      page.emit("request", { isNavigationRequest: () => true, frame: () => page._mainFrame });
    },
    async goto(u: string) {
      if (u.includes("fail")) {
        throw new Error(`page.goto: net::ERR_NAME_NOT_RESOLVED at ${u}`);
      }
      page._url = u;
      page._title = `title:${u}`;
      page.emit("domcontentloaded");
    },
    async goBack() {
      page._url = `${page._url}#back`;
      page.emit("domcontentloaded");
    },
    async goForward() {
      page.emit("domcontentloaded");
    },
    async reload() {
      page.emit("load");
    },
    async close() {
      page.emit("close");
    }
  };
  return page;
}

interface FakePage {
  _url: string;
  _title: string;
  _favicon: string;
  _mainFrame: { id: string };
  url(): string;
  title(): Promise<string>;
  mainFrame(): { id: string };
  evaluate(fn?: unknown): Promise<string>;
  context(): BrowserContext;
  on(event: string, cb: (arg?: unknown) => void): FakePage;
  off(event: string, cb: (arg?: unknown) => void): FakePage;
  emit(event: string, arg?: unknown): void;
  startNav(): void;
  goto(u: string): Promise<void>;
  goBack(): Promise<void>;
  goForward(): Promise<void>;
  reload(): Promise<void>;
  close(): Promise<void>;
}

interface FakeContext {
  pages(): Page[];
  on(event: string, cb: (page: Page) => void): void;
  off(event: string, cb: (page: Page) => void): void;
  newPage(): Promise<Page>;
  spawnPopup(url: string, title: string): FakePage;
}

/** A fake Playwright context: `newPage`/popups emit the 'page' event the manager listens to. */
function fakeContext(): FakeContext {
  const pages: FakePage[] = [];
  const pageListeners = new Set<(page: Page) => void>();
  const ctx: FakeContext = {
    pages() {
      return pages as unknown as Page[];
    },
    on(event, cb) {
      if (event === "page") pageListeners.add(cb);
    },
    off(event, cb) {
      if (event === "page") pageListeners.delete(cb);
    },
    async newPage() {
      const p = fakePage(ctx, "about:blank", "");
      pages.push(p);
      for (const cb of [...pageListeners]) cb(p as unknown as Page);
      return p as unknown as Page;
    },
    // A popup / window.open / OAuth target the PAGE opens: it just appears as a new context page.
    spawnPopup(url, title) {
      const p = fakePage(ctx, url, title);
      pages.push(p);
      for (const cb of [...pageListeners]) cb(p as unknown as Page);
      return p;
    }
  };
  return ctx;
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe("BrowserTabManager", () => {
  it("adopts EXISTING context pages on attach and marks one active", async () => {
    const ctx = fakeContext();
    // A page already exists in the context before the manager attaches (the shared-browser case).
    await ctx.newPage();
    const active: Page[] = [];
    const mgr = new BrowserTabManager(ctx as unknown as BrowserContext, { onActiveChange: (p) => active.push(p) });
    mgr.attach(); // enumerates context.pages() → adopts + activates the first
    await flush();
    const list = mgr.list();
    expect(list.length).toBe(1);
    expect(list[0]!.active).toBe(true);
    expect(active.length).toBe(1);
    mgr.dispose();
  });

  it("a popup appears in the strip and — while the policy allows — steals focus (re-point signal fires)", async () => {
    const ctx = fakeContext();
    const active: Page[] = [];
    let takeoverStreaming = false;
    const mgr = new BrowserTabManager(ctx as unknown as BrowserContext, {
      onActiveChange: (p) => active.push(p),
      shouldActivateNewTab: () => takeoverStreaming
    });
    mgr.attach();
    const first = await ctx.newPage(); // first tab → active
    await flush();
    expect(mgr.activePage()).toBe(first);
    const firstActiveCalls = active.length;

    // A popup opens while NOT streaming → it appears but does NOT steal focus.
    const bg = ctx.spawnPopup("https://bg.co/", "BG");
    await flush();
    expect(mgr.list().map((t) => t.url)).toContain("https://bg.co/");
    expect(mgr.activePage()).toBe(first);
    expect(active.length).toBe(firstActiveCalls); // no re-point

    // A popup opens DURING a take-over → it steals focus (screencast must follow the OAuth window).
    takeoverStreaming = true;
    const popup = ctx.spawnPopup("https://accounts.google.com/o/oauth2", "Sign in");
    await flush();
    expect(mgr.activePage()).toBe(popup);
    expect(active.at(-1)).toBe(popup); // onActiveChange fired for the popup → provider retargets
    mgr.dispose();
  });

  it("a popup that auto-activated hands the page back to the tab it opened from when it closes", async () => {
    const ctx = fakeContext();
    const mgr = new BrowserTabManager(ctx as unknown as BrowserContext, { shouldActivateNewTab: () => true });
    mgr.attach();
    const a = await ctx.newPage();
    const b = await ctx.newPage();
    await flush();
    mgr.activate(mgr.list()[0]!.id); // the agent works on A; B is open beside it
    expect(mgr.activePage()).toBe(a);
    const popup = ctx.spawnPopup("https://accounts.example.test/signin", "Sign in");
    await flush();
    expect(mgr.activePage()).toBe(popup);
    await popup.close(); // the sign-in window closes itself
    await flush();
    expect(mgr.activePage()).toBe(a); // back on the opener, not on the last tab (B)
    expect(mgr.activePage()).not.toBe(b);
    mgr.dispose();
  });

  it("nested popups hand the page back one opener at a time: C to B, then B to A", async () => {
    const ctx = fakeContext();
    const mgr = new BrowserTabManager(ctx as unknown as BrowserContext, { shouldActivateNewTab: () => true });
    mgr.attach();
    const a = await ctx.newPage();
    await ctx.newPage();
    await flush();
    mgr.activate(mgr.list()[0]!.id);
    const b = ctx.spawnPopup("https://example.test/b", "B");
    await flush();
    expect(mgr.activePage()).toBe(b);
    const c = ctx.spawnPopup("https://example.test/c", "C");
    await flush();
    expect(mgr.activePage()).toBe(c);
    await c.close();
    await flush();
    expect(mgr.activePage()).toBe(b);
    await b.close();
    await flush();
    expect(mgr.activePage()).toBe(a);
    mgr.dispose();
  });

  it("when the opener closes first, closing its popup falls back to the neighbour", async () => {
    const ctx = fakeContext();
    const mgr = new BrowserTabManager(ctx as unknown as BrowserContext, { shouldActivateNewTab: () => true });
    mgr.attach();
    const a = await ctx.newPage();
    const other = await ctx.newPage();
    await flush();
    mgr.activate(mgr.list()[0]!.id);
    const popup = ctx.spawnPopup("https://example.test/p", "P");
    await flush();
    await a.close();
    await flush();
    expect(mgr.activePage()).toBe(popup);
    await popup.close();
    await flush();
    expect(mgr.activePage()).toBe(other);
    mgr.dispose();
  });

  it("a popup closed after the user switched away does not pull the page back to its opener", async () => {
    const ctx = fakeContext();
    const mgr = new BrowserTabManager(ctx as unknown as BrowserContext, { shouldActivateNewTab: () => true });
    mgr.attach();
    const a = await ctx.newPage();
    const b = await ctx.newPage();
    await flush();
    mgr.activate(mgr.list()[0]!.id);
    const popup = ctx.spawnPopup("https://example.test/report", "Report");
    await flush();
    const ids = mgr.list().map((t) => t.id);
    mgr.activate(ids[1]!); // switch to B
    mgr.activate(ids[2]!); // and back to the popup
    await popup.close();
    await flush();
    expect(mgr.activePage()).toBe(b); // the previous neighbour, as before
    expect(mgr.activePage()).not.toBe(a);
    mgr.dispose();
  });

  it("opens, switches, and closes tabs; closing the active tab activates a neighbor", async () => {
    const ctx = fakeContext();
    const active: Page[] = [];
    const changes: BrowserTabDescriptor[][] = [];
    const mgr = new BrowserTabManager(ctx as unknown as BrowserContext, {
      onActiveChange: (p) => active.push(p),
      onChange: (tabs) => changes.push(tabs)
    });
    mgr.attach();
    const first = await ctx.newPage();
    await flush();

    // Open a second tab (explicit new → activates + navigates).
    const listAfterNew = await mgr.openTab("example.com");
    await flush();
    expect(listAfterNew.length).toBe(2);
    const second = mgr.activePage();
    expect(second).not.toBe(first);
    // The address bar normalized the bare host to https (a real browser would add the trailing slash; the
    // fake stores the goto arg verbatim, so we assert the normalized https:// form).
    expect(mgr.list().find((t) => t.active)?.url).toBe("https://example.com");

    const firstId = mgr.list().find((t) => t.url === "about:blank")?.id ?? mgr.list()[0]!.id;
    const secondId = mgr.list().find((t) => t.active)!.id;

    // Switch back to the first tab.
    mgr.activate(firstId);
    expect(mgr.activeTabId()).toBe(firstId);
    expect(active.at(-1)).toBe(first);

    // Close the (now active) first tab → the neighbor (second) becomes active.
    await mgr.closeTab(firstId);
    await flush();
    expect(mgr.list().length).toBe(1);
    expect(mgr.activeTabId()).toBe(secondId);
    expect(mgr.list()[0]!.active).toBe(true);
    expect(changes.length).toBeGreaterThan(0);
    mgr.dispose();
  });

  it("navigate/back/forward/reload act on the active tab", async () => {
    const ctx = fakeContext();
    const mgr = new BrowserTabManager(ctx as unknown as BrowserContext, {});
    mgr.attach();
    await ctx.newPage();
    await flush();
    await mgr.navigateActive("https://x.co/page");
    expect(mgr.list().find((t) => t.active)?.url).toBe("https://x.co/page");
    await mgr.back();
    expect(mgr.list().find((t) => t.active)?.url).toContain("#back");
    // forward/reload are best-effort no-throws.
    await expect(mgr.forward()).resolves.toBeDefined();
    await expect(mgr.reload()).resolves.toBeDefined();
    mgr.dispose();
  });

  it("refreshes the cached title on navigation and reflects it in the strip", async () => {
    const ctx = fakeContext();
    const mgr = new BrowserTabManager(ctx as unknown as BrowserContext, {});
    mgr.attach();
    await ctx.newPage();
    await flush();
    await mgr.navigateActive("https://titled.co/");
    await flush();
    expect(mgr.list().find((t) => t.active)?.title).toBe("title:https://titled.co/");
    mgr.dispose();
  });

  it("tracks per-tab loading: nav-start (main-frame request) → true, 'load' → false, for a BACKGROUND tab", async () => {
    const ctx = fakeContext();
    const changes: BrowserTabDescriptor[][] = [];
    const mgr = new BrowserTabManager(ctx as unknown as BrowserContext, { onChange: (t) => changes.push(t) });
    mgr.attach();
    await ctx.newPage();
    await flush();
    // A background popup that is NOT the active tab still spins independently.
    const bg = ctx.spawnPopup("https://bg.co/", "BG");
    await flush();
    expect(mgr.list().find((t) => t.url === "https://bg.co/")?.loading).toBe(false);

    bg.startNav(); // top-level navigation request → loading
    expect(mgr.list().find((t) => t.url === "https://bg.co/")?.loading).toBe(true);
    expect(changes.at(-1)?.find((t) => t.url === "https://bg.co/")?.loading).toBe(true);

    bg.emit("load"); // done
    expect(mgr.list().find((t) => t.url === "https://bg.co/")?.loading).toBe(false);
    mgr.dispose();
  });

  it("captures a per-tab favicon and reflects it in the strip; setActiveLoading clears the active spinner", async () => {
    const ctx = fakeContext();
    const mgr = new BrowserTabManager(ctx as unknown as BrowserContext, {});
    mgr.attach();
    const p = (await ctx.newPage()) as unknown as FakePage;
    await flush();
    p._favicon = "https://x.co/icon.png";
    p._title = "X";
    p.emit("load"); // onLoad → refreshMeta reads title + favicon
    await flush();
    const active = mgr.list().find((t) => t.active)!;
    expect(active.favicon).toBe("https://x.co/icon.png");
    expect(active.title).toBe("X");

    // A stop aborts the active load: setActiveLoading(false) clears the spinner.
    p.startNav();
    expect(mgr.list().find((t) => t.active)?.loading).toBe(true);
    mgr.setActiveLoading(false);
    expect(mgr.list().find((t) => t.active)?.loading).toBe(false);
    mgr.dispose();
  });

  it("refreshes title/url on a main-frame framenavigated (SPA history.pushState), not only full loads", async () => {
    const ctx = fakeContext();
    const mgr = new BrowserTabManager(ctx as unknown as BrowserContext, {});
    mgr.attach();
    const p = (await ctx.newPage()) as unknown as FakePage;
    await flush();
    // A client-side route change: title flips with no load event; a main-frame framenavigated refreshes it.
    p._title = "SPA route 2";
    p.emit("framenavigated", p._mainFrame);
    await flush();
    expect(mgr.list().find((t) => t.active)?.title).toBe("SPA route 2");
    mgr.dispose();
  });

  it("surfaces a navigation error (host unreachable) instead of swallowing it", async () => {
    const ctx = fakeContext();
    const mgr = new BrowserTabManager(ctx as unknown as BrowserContext, {});
    mgr.attach();
    await ctx.newPage();
    await flush();

    await mgr.navigateActive("https://fail.example/");
    expect(mgr.lastNavError()).toMatch(/ERR_NAME_NOT_RESOLVED/);
    expect(mgr.lastNavError()).toContain("fail.example");
    // A subsequent successful navigation clears the error.
    await mgr.navigateActive("https://ok.co/");
    expect(mgr.lastNavError()).toBeUndefined();
    mgr.dispose();
  });
});

describe("normalizeNavUrl", () => {
  it("keeps a valid scheme, https-prefixes a bare host, and drops empty input", () => {
    expect(normalizeNavUrl("https://a.co/x")).toBe("https://a.co/x");
    expect(normalizeNavUrl("http://a.co")).toBe("http://a.co");
    expect(normalizeNavUrl("about:blank")).toBe("about:blank");
    expect(normalizeNavUrl("example.com/path")).toBe("https://example.com/path");
    expect(normalizeNavUrl("  ")).toBeUndefined();
    expect(normalizeNavUrl(undefined)).toBeUndefined();
  });
});

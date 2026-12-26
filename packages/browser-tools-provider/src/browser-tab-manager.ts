/**
 * The TAB MODEL for a multi-tab interactive take-over (V2.1 MULTI-TAB): a thin, credential-agnostic manager
 * over ONE Playwright {@link BrowserContext} that turns "a page" into "a real browser with tabs".
 *
 * It maintains an ORDERED list of every page in the context — including popups / new windows the page itself
 * opens (`window.open`, `target=_blank`, an OAuth "Continue with Google" flow) — each with a STABLE id, a
 * cached title, and its live url, and tracks WHICH tab is active. When a new page appears it becomes a
 * candidate to auto-activate: the manager asks `shouldActivateNewTab` (without one, a new page stays in the
 * background). The provider's answer follows its `autoActivateNewTabs` option. When a tab that auto-activated
 * closes while still active, the tab that was active before it (its opener) becomes active again. It
 * exposes the browser-chrome verbs a "full browser" needs — open / switch / close, and address-bar
 * navigate / back / forward / reload on the active tab.
 *
 * Two callbacks are the seam to the rest of the take-over stack, so this module stays pure tab-bookkeeping:
 *   - {@link BrowserTabManagerOptions.onActiveChange} fires when the ACTIVE page changes (switch, close of the
 *     active tab, or an auto-activated popup) — the provider re-points the CDP screencast+input to it;
 *   - {@link BrowserTabManagerOptions.onChange} fires whenever the tab list OR a tab's title/url changes — the
 *     session provider re-syncs the strip to the panel (piggy-backed on the frame stream).
 *
 * It owns NO credential logic: the frame mask + the human-action log live one layer up; user-driven
 * navigations are logged there via the CDP navigation reporter (URL only), never here.
 *
 * @module browser-tab-manager
 */

import type { BrowserContext, Page } from "playwright";
import { untilBrowserEnds } from "./browser-start-limit.js";

/** One tab in the take-over browser as the strip renders it: stable id + cached title + live url + frontmost. */
export interface BrowserTabDescriptor {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly active: boolean;
  /** True while this tab's main frame is loading (nav-start → true, load → false) — the per-chip spinner, for
   *  BACKGROUND tabs too, independent of which tab is active. */
  readonly loading?: boolean;
  /** The tab's favicon (absolute url or data: URI); empty/absent ⇒ the strip falls back to a globe. */
  readonly favicon?: string;
  /** History availability for the ACTIVE tab (populated on the frame from CDP); undefined for background tabs. */
  readonly canGoBack?: boolean;
  readonly canGoForward?: boolean;
}

export interface BrowserTabManagerOptions {
  /** Stable id factory (default a monotonic `tab_<n>` counter). Ids are stable for a tab's lifetime. */
  readonly idFactory?: () => string;
  /** Optional durable identity, resolved before a tab is exposed or receives input. */
  readonly identityForPage?: (page: Page) => Promise<string>;
  /** Fires when the ACTIVE page changes — the provider re-points the screencast + input to it. */
  readonly onActiveChange?: (page: Page) => void;
  /** Fires when the tab list OR a tab's title/url changes — the session provider re-syncs the strip. */
  readonly onChange?: (tabs: BrowserTabDescriptor[]) => void;
  /**
   * Decide whether a NEWLY-appeared tab/popup should take the active slot. The FIRST tab activates in any
   * case. Without this callback a new tab stays in the background. The provider activates a new tab while a
   * take-over is streaming, and otherwise when `autoActivateNewTabs` is on (its default), the page was not
   * open when the context was adopted, and its address is inside the allowed origins.
   */
  readonly shouldActivateNewTab?: (page: Page) => boolean;
}

/** Internal per-tab record: identity + the live page + a cached title/favicon/loading + its listener disposers. */
interface TabEntry {
  readonly id: string;
  readonly page: Page;
  title: string;
  favicon: string;
  loading: boolean;
  readonly disposers: Array<() => void>;
}

/**
 * A live, ordered tab model over one Playwright context. Construct once per shared browser context, `attach()`
 * to adopt the existing page(s) + subscribe to new ones, and drive it with the browser-chrome verbs. Not
 * reusable after `dispose()`.
 */
export class BrowserTabManager {
  private readonly context: BrowserContext;
  private readonly idFactory: () => string;
  private readonly identityForPage: BrowserTabManagerOptions["identityForPage"];
  private readonly registrations = new Map<Page, Promise<void>>();
  private registrationError: unknown;
  private readonly onActiveChange: ((page: Page) => void) | undefined;
  private readonly onChange: ((tabs: BrowserTabDescriptor[]) => void) | undefined;
  private readonly shouldActivateNewTab: ((page: Page) => boolean) | undefined;
  private readonly entries: TabEntry[] = [];
  private activeId: string | undefined;
  /** Each tab that auto-activated and the tab that was active before it, oldest first, while no other switch has happened. */
  private returnOnClose: { readonly tabId: string; readonly openerId: string }[] = [];
  private contextDisposer: (() => void) | undefined;
  private disposed = false;
  private tick = 0;
  /** The last address-bar navigation error (undefined on success), surfaced on the /tabs result instead of a silent no-op. */
  private pendingNavError: string | undefined;

  constructor(context: BrowserContext, options: BrowserTabManagerOptions = {}) {
    this.context = context;
    this.identityForPage = options.identityForPage;
    this.idFactory = options.idFactory ?? (() => `tab_${(this.tick += 1).toString(36)}`);
    this.onActiveChange = options.onActiveChange;
    this.onChange = options.onChange;
    this.shouldActivateNewTab = options.shouldActivateNewTab;
  }

  /** Adopt the context's existing pages + subscribe to future ones (popups included). Idempotent-ish: call once. */
  attach(): void {
    const onPage = (page: Page): void => this.register(page);
    this.context.on("page", onPage);
    this.contextDisposer = () => this.context.off("page", onPage);
    for (const page of this.context.pages()) {
      this.register(page);
    }
  }

  /** Wait for actual target identities. Failure never substitutes a client-local tab ID. */
  async ready(): Promise<void> {
    while (this.registrations.size > 0) await Promise.all(this.registrations.values());
    if (this.registrationError !== undefined) throw this.registrationError;
  }

  /** The live active page, or undefined before any tab exists. All chrome verbs act on this. */
  activePage(): Page | undefined {
    return this.entries.find((e) => e.id === this.activeId)?.page;
  }

  /** The active tab's stable id (stamped on outbound frames so the strip highlights the right tab). */
  activeTabId(): string | undefined {
    return this.activeId;
  }

  /** The ordered strip snapshot: stable id + cached title/favicon + LIVE url (read fresh) + loading + frontmost. */
  list(): BrowserTabDescriptor[] {
    return this.entries.map((e) => ({
      id: e.id,
      title: e.title,
      url: safeUrl(e.page),
      active: e.id === this.activeId,
      loading: e.loading,
      ...(e.favicon.length > 0 ? { favicon: e.favicon } : {})
    }));
  }

  /** The last address-bar navigation error, or undefined when the most recent navigate/open succeeded. */
  lastNavError(): string | undefined {
    return this.pendingNavError;
  }

  /** Optimistically clear the ACTIVE tab's loading flag (the Stop button aborted the load) + notify the strip. */
  setActiveLoading(loading: boolean): void {
    const entry = this.entries.find((e) => e.id === this.activeId);
    if (entry !== undefined) {
      this.setLoading(entry, loading);
    }
  }

  /** Open a new tab (default about:blank) and activate it; optionally navigate it. Returns the fresh strip. */
  async openTab(url?: string): Promise<BrowserTabDescriptor[]> {
    this.pendingNavError = undefined;
    const page = await untilBrowserEnds(this.context.browser?.(), this.context.newPage());
    await this.ready();
    // `context.on('page')` already registered + (per policy) may have activated it; force-activate an
    // explicit new tab so the operator lands on what they just opened, regardless of the popup policy.
    const entry = this.entries.find((e) => e.page === page);
    if (entry !== undefined) {
      this.setActive(entry.id);
    }
    const target = normalizeNavUrl(url);
    if (target !== undefined) {
      await this.gotoTracked(page, target, entry);
    }
    return this.list();
  }

  /** Restore the recorded tab strip after CDP enumerates existing targets in a different order. */
  restoreOrder(ids: readonly string[]): void {
    const positions = new Map(ids.map((id, index) => [id, index]));
    if (positions.size !== ids.length) throw new Error("Duplicate persistent tab identity.");
    this.entries.sort((a, b) => (positions.get(a.id) ?? ids.length) - (positions.get(b.id) ?? ids.length));
    this.emitChange();
  }

  /** Switch the active tab. Unknown id is a no-op (the caller already validated existence-agnostic input). */
  activate(id: string): BrowserTabDescriptor[] {
    if (this.entries.some((e) => e.id === id)) {
      this.setActive(id);
    }
    return this.list();
  }

  /** Close a tab by id (Playwright `page.close`); the close listener removes it + activates a neighbor. */
  async closeTab(id: string): Promise<BrowserTabDescriptor[]> {
    const entry = this.entries.find((e) => e.id === id);
    if (entry !== undefined) {
      await entry.page.close().catch(() => undefined);
      // A headless/fake page may not emit 'close' synchronously; reconcile defensively so the strip is correct.
      this.remove(entry.page);
    }
    return this.list();
  }

  /** Address-bar navigate on the active tab (scheme-normalized). No active tab ⇒ no-op. Captures a nav error. */
  async navigateActive(url: string): Promise<BrowserTabDescriptor[]> {
    this.pendingNavError = undefined;
    const page = this.activePage();
    const target = normalizeNavUrl(url);
    if (page !== undefined && target !== undefined) {
      await this.gotoTracked(page, target, this.entries.find((e) => e.id === this.activeId));
    }
    return this.list();
  }

  /**
   * `page.goto` with loading truth + error surfacing: mark the tab loading, and on a failure (host unreachable /
   * invalid) record a concise `pendingNavError` instead of swallowing it, then clear loading (no `load` fires on
   * a failed navigation). Success leaves loading to the page's own `load` event to clear.
   */
  private async gotoTracked(page: Page, target: string, entry: TabEntry | undefined): Promise<void> {
    if (entry !== undefined) {
      this.setLoading(entry, true);
    }
    try {
      await page.goto(target, { waitUntil: "domcontentloaded" });
    } catch (error) {
      this.pendingNavError = navErrorMessage(error, target);
      if (entry !== undefined) {
        this.setLoading(entry, false);
      }
    }
  }

  /** Back / forward / reload on the active tab (best-effort, like the agent's history navigation). */
  async back(): Promise<BrowserTabDescriptor[]> {
    await this.activePage()?.goBack().catch(() => undefined);
    return this.list();
  }
  async forward(): Promise<BrowserTabDescriptor[]> {
    await this.activePage()?.goForward().catch(() => undefined);
    return this.list();
  }
  async reload(): Promise<BrowserTabDescriptor[]> {
    await this.activePage()?.reload().catch(() => undefined);
    return this.list();
  }

  /** Tear down every listener. Idempotent; leaves the pages themselves untouched (the provider owns closing). */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.contextDisposer?.();
    this.contextDisposer = undefined;
    for (const entry of this.entries) {
      for (const off of entry.disposers) {
        off();
      }
    }
    this.entries.length = 0;
    this.activeId = undefined;
    this.returnOnClose = [];
  }

  // ── internals ──────────────────────────────────────────────────────────

  /** Adopt one page: assign a stable id, wire its close + navigation/title/loading listeners, maybe activate, notify. */
  private register(page: Page): void {
    if (this.disposed || this.entries.some((e) => e.page === page)) {
      return;
    }
    if (this.identityForPage !== undefined) {
      if (this.registrations.has(page)) return;
      const pending = this.identityForPage(page).then(id => {
        if (!this.disposed && !page.isClosed()) this.registerIdentity(page, id);
      }).catch(error => { if (!this.disposed && !page.isClosed()) this.registrationError = error; }).finally(() => { this.registrations.delete(page); });
      this.registrations.set(page, pending);
      return;
    }
    this.registerIdentity(page, this.idFactory());
  }

  private registerIdentity(page: Page, id: string): void {
    if (this.entries.some(entry => entry.id === id && entry.page !== page)) throw new Error("Browser target identity collision.");
    const entry: TabEntry = { id, page, title: "", favicon: "", loading: false, disposers: [] };
    this.entries.push(entry);

    const onClose = (): void => this.remove(page);
    // Refresh title + favicon + push a strip change on each main-frame navigation / load (url is read live).
    const onNav = (): void => void this.refreshMeta(entry);
    // A main-frame navigation REQUEST is the loading START (link click, address-bar, agent nav); 'load' is DONE.
    // `framenavigated` (main frame) also covers SPA history.pushState — a title/url change with no load event.
    const mainFrame = safeMainFrame(page);
    const onRequest = (req: unknown): void => {
      if (isMainNavigationRequest(req, mainFrame)) {
        this.setLoading(entry, true);
      }
    };
    const onLoad = (): void => {
      this.setLoading(entry, false);
      void this.refreshMeta(entry);
    };
    const onFrameNavigated = (frame: unknown): void => {
      if (mainFrame === undefined || frame === mainFrame) {
        void this.refreshMeta(entry);
      }
    };
    page.on("close", onClose);
    page.on("domcontentloaded", onNav);
    page.on("load", onLoad);
    safeOn(page, "request", onRequest);
    safeOn(page, "framenavigated", onFrameNavigated);
    entry.disposers.push(
      () => page.off("close", onClose),
      () => page.off("domcontentloaded", onNav),
      () => page.off("load", onLoad),
      () => safeOff(page, "request", onRequest),
      () => safeOff(page, "framenavigated", onFrameNavigated)
    );

    // First tab always takes the active slot; a later popup/tab activates only if the policy says so.
    const isFirst = this.activeId === undefined;
    const shouldActivate = isFirst || this.shouldActivateNewTab?.(page) === true;
    void this.refreshMeta(entry, false);
    if (shouldActivate) {
      const openerId = this.activeId;
      this.setActive(id, true, true);
      if (!isFirst && openerId !== undefined && openerId !== id) this.returnOnClose.push({ tabId: id, openerId });
    } else {
      this.emitChange();
    }
  }

  /** Set a tab's loading flag; notify the strip only on a real change (background tabs spin independently). */
  private setLoading(entry: TabEntry, loading: boolean): void {
    if (this.disposed || !this.entries.includes(entry) || entry.loading === loading) {
      return;
    }
    entry.loading = loading;
    this.emitChange();
  }

  /** Remove a closed/gone page; if it was active, activate a sensible neighbor (the previous, else the first). */
  private remove(page: Page): void {
    const index = this.entries.findIndex((e) => e.page === page);
    if (index === -1) {
      return;
    }
    const [removed] = this.entries.splice(index, 1);
    for (const off of removed!.disposers) {
      off();
    }
    const returnTo = this.returnOnClose.find((record) => record.tabId === removed!.id)?.openerId;
    this.returnOnClose = this.returnOnClose.filter((record) => record.tabId !== removed!.id && record.openerId !== removed!.id);
    if (this.activeId === removed!.id) {
      this.activeId = undefined;
      // A popup that auto-activated hands the page back to the tab it opened from, as a desktop browser does.
      const opener = returnTo === undefined ? undefined : this.entries.find((e) => e.id === returnTo);
      const neighbor = opener ?? this.entries[index - 1] ?? this.entries[0];
      if (neighbor !== undefined) {
        this.setActive(neighbor.id, true, opener !== undefined);
        return;
      }
    }
    this.emitChange();
  }

  /** Set the active tab + (when it truly changed) fire onActiveChange so the screencast re-points; then notify. */
  private setActive(id: string, force = false, keepReturns = false): void {
    const changed = this.activeId !== id;
    if (changed && !keepReturns) this.returnOnClose = [];
    this.activeId = id;
    if (changed || force) {
      const page = this.entries.find((e) => e.id === id)?.page;
      if (page !== undefined) {
        this.onActiveChange?.(page);
      }
    }
    this.emitChange();
  }

  /**
   * Re-read a tab's title + favicon into the cache; notify on a real change (or when asked to always notify).
   * Fired on load / domcontentloaded / main-frame navigation (SPA pushState included), so a background chip's
   * title/host/favicon stay live, not just on full page loads.
   */
  private async refreshMeta(entry: TabEntry, notify = true): Promise<void> {
    let title: string;
    try {
      title = await entry.page.title();
    } catch {
      /* a navigating/closing page can reject title() — keep the last cached value */
      return;
    }
    const favicon = await readFavicon(entry.page);
    if (this.disposed || !this.entries.includes(entry)) {
      return;
    }
    const changed = entry.title !== title || entry.favicon !== favicon;
    entry.title = title;
    entry.favicon = favicon;
    if (notify && changed) {
      this.emitChange();
    }
  }

  private emitChange(): void {
    if (!this.disposed) {
      this.onChange?.(this.list());
    }
  }
}

/** Read a page's url without throwing on a torn-down page. */
function safeUrl(page: Page): string {
  try {
    return page.url();
  } catch {
    return "";
  }
}

/** Max favicon string kept in the strip (a data: URI favicon can be large — beyond this we drop it → globe). */
const MAX_FAVICON_CHARS = 32_768;

/**
 * Resolve a page's favicon to an absolute url (or data: URI) — the strip's per-tab site icon. Reads the
 * document's `link[rel~="icon"]` href, falling back to the origin's `/favicon.ico`. Best-effort and bounded:
 * any failure (a navigating/CSP page, an over-large data: URI) yields "" so the strip shows a globe.
 */
async function readFavicon(page: Page): Promise<string> {
  try {
    const raw = await (page as { evaluate?: (fn: () => string) => Promise<string> }).evaluate?.(() => {
      const links = Array.from(document.querySelectorAll('link[rel~="icon"], link[rel="shortcut icon"]'));
      for (const link of links) {
        const href = link.getAttribute("href");
        if (href !== null && href.length > 0) {
          try {
            return new URL(href, document.baseURI).href;
          } catch {
            /* try the next candidate */
          }
        }
      }
      try {
        return new URL("/favicon.ico", location.origin).href;
      } catch {
        return "";
      }
    });
    const favicon = typeof raw === "string" ? raw : "";
    return favicon.length > 0 && favicon.length <= MAX_FAVICON_CHARS ? favicon : "";
  } catch {
    return "";
  }
}

/** A concise, credential-safe navigation error for the address bar (host+reason, never a query string). */
function navErrorMessage(error: unknown, target: string): string {
  const host = ((): string => {
    try {
      return new URL(target).host || target;
    } catch {
      return target;
    }
  })();
  const raw = error instanceof Error ? error.message : String(error);
  // Prefer the Chromium net error code when present (ERR_NAME_NOT_RESOLVED, ERR_CONNECTION_REFUSED, …).
  const code = /ERR_[A-Z_]+/.exec(raw)?.[0];
  return code !== undefined ? `${code} — couldn't load ${host}` : `couldn't load ${host}`;
}

/** The page's main frame, or undefined on a fake/torn-down page (so listeners degrade to "treat all as main"). */
function safeMainFrame(page: Page): unknown {
  try {
    return (page as { mainFrame?: () => unknown }).mainFrame?.();
  } catch {
    return undefined;
  }
}

/** True iff a Playwright request is a top-level (main-frame) navigation — the loading START signal. */
function isMainNavigationRequest(req: unknown, mainFrame: unknown): boolean {
  try {
    const r = req as { isNavigationRequest?: () => boolean; frame?: () => unknown };
    if (typeof r.isNavigationRequest !== "function" || !r.isNavigationRequest()) {
      return false;
    }
    return mainFrame === undefined || r.frame?.() === mainFrame;
  } catch {
    return false;
  }
}

/** Subscribe to a page event, tolerating a fake page that doesn't emit it (the listener simply never fires). */
function safeOn(page: Page, event: string, cb: (arg: unknown) => void): void {
  try {
    (page as { on?: (e: string, cb: (arg: unknown) => void) => void }).on?.(event, cb);
  } catch {
    /* a page without this event surface just never fires it */
  }
}

function safeOff(page: Page, event: string, cb: (arg: unknown) => void): void {
  try {
    (page as { off?: (e: string, cb: (arg: unknown) => void) => void }).off?.(event, cb);
  } catch {
    /* best-effort teardown */
  }
}

/**
 * Normalize an address-bar string into a navigable URL (mirrors what an address bar does): an already-valid
 * URL is used verbatim; a bare host/path gets an `https://` scheme. Empty/whitespace ⇒ undefined (no-op).
 */
export function normalizeNavUrl(url: string | undefined): string | undefined {
  if (typeof url !== "string") {
    return undefined;
  }
  const trimmed = url.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) || /^about:/i.test(trimmed)) {
    return trimmed;
  }
  return `https://${trimmed}`;
}

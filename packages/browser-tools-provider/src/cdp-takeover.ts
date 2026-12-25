/**
 * The CDP take-over channel (V2 INTERACTIVE-TAKEOVER §2.1): the single technical seam that makes the panel's
 * browser view DRIVABLE and works HEADLESS — the unlock for managed/remote take-over where V1's real-OS-window
 * mechanism structurally cannot run.
 *
 * Over one `page.context().newCDPSession(page)` it exposes three capabilities, all headless-capable:
 *   - frames OUT: `Page.startScreencast` (JPEG) → `Page.screencastFrame` (base64 + metadata), ACKED each frame
 *     with `Page.screencastFrameAck` (MANDATORY — Chromium stalls the stream without the ack) and re-emitted;
 *   - input IN: `Input.dispatchMouseEvent` / `Input.dispatchKeyEvent`, coordinates arriving NORMALIZED to the
 *     streamed frame ([0,1]) and scaled to the live CSS viewport here;
 *   - a credential-safe REPORTER: a document script (`Page.addScriptToEvaluateOnNewDocument` + a
 *     `Runtime.addBinding`) that reports focus/blur of sensitive fields, coarse click/submit descriptors, and
 *     field edits — carrying element attributes and NAMES only, NEVER a typed value — so the human-action log
 *     is derived from safe page signals, not from the raw key stream that transits the input path.
 *
 * This channel is a dumb CDP transport: it always acks frames and forwards signals verbatim. The GATE (input
 * refused unless a take-over window is open) and the MASK (withhold a filled-password frame, suppress
 * keystroke-derived logging) live one layer up in the session provider — the take-over authority.
 *
 * Chromium-only: `newCDPSession` is a Chromium capability; `start()` throws a clear error on firefox/webkit so
 * the caller degrades to V1's local-window handoff (fail-closed, never a broken screencast).
 *
 * @module cdp-takeover
 */

import type { CDPSession, Page } from "playwright";
import { listenForTakeoverDownloads, type TakeoverDownloadEvents } from "./takeover-downloads.js";

/** One re-emitted screencast frame. `width`/`height` are the frame's CSS device dims (coords normalize to them). */
export interface TakeoverScreencastFrame {
  readonly seq: number;
  readonly format: "jpeg";
  readonly base64: string;
  readonly width: number;
  readonly height: number;
  readonly offsetTop: number;
  /** CSS `cursor` keyword of the element currently under the human's pointer (pointer/text/default/…), so the
   *  panel can shape the real OS cursor naturally like a browser. Sanitized to a safe keyword; "default" when unknown. */
  readonly cursor?: string;
  // ── COMPLETENESS (active-tab chrome state, stamped on every frame like `cursor`): the panel's throbber /
  //    progress bar / stop-button / back-forward affordances read these off the frame. Kept fresh from CDP
  //    (load lifecycle + navigation history + security) and re-seeded per target on retarget, so a tab switch
  //    inherits the new tab's state. All OPTIONAL so a fake/unwired frame stamps nothing. ──
  /** True while the ACTIVE tab's main frame is loading (nav-start → true, load/stop → false). */
  readonly loading?: boolean;
  /** History availability for the ACTIVE tab (from `Page.getNavigationHistory`): greys the back/forward buttons. */
  readonly canGoBack?: boolean;
  readonly canGoForward?: boolean;
  /** Coarse connection-security keyword for the ACTIVE tab (secure/insecure/neutral/unknown) — a real lock, not scheme-guessing. */
  readonly security?: string;
}

/**
 * One download event on the take-over context: a file name and a coarse state, never the file contents. The
 * channel reports `begin` and then `completed` or `canceled`, each with the same `id`, `filename` and `url`, from Playwright's
 * `download` event; that event carries no byte progress, so `inprogress` and the byte fields are not sent by
 * this channel. `url` is the download URL exactly as the browser reports it, query string included, so treat
 * it as sensitive: a signed download link carries its token there.
 */
export interface TakeoverDownload {
  /** Stable opaque per-download id, including for identical filenames/URLs. Optional for legacy sources. */
  readonly id?: string;
  readonly state: "begin" | "inprogress" | "completed" | "canceled";
  readonly filename?: string;
  readonly url?: string;
  readonly receivedBytes?: number;
  readonly totalBytes?: number;
}

/** CSS cursor keywords we let through to the panel (a custom `url(...)` cursor can't resolve cross-origin, so it
 *  falls back to its trailing keyword or "default"). Covers the shapes a real browser shows while hovering. */
const SAFE_CURSOR_KEYWORDS: ReadonlySet<string> = new Set([
  "default", "pointer", "text", "wait", "help", "move", "not-allowed", "crosshair", "grab", "grabbing",
  "progress", "cell", "copy", "alias", "context-menu", "vertical-text", "zoom-in", "zoom-out", "no-drop",
  "col-resize", "row-resize", "n-resize", "e-resize", "s-resize", "w-resize", "ne-resize", "nw-resize",
  "se-resize", "sw-resize", "ew-resize", "ns-resize", "nesw-resize", "nwse-resize", "all-scroll", "none", "auto"
]);

/** Reduce a computed `cursor` value (possibly `url(x) 2 2, pointer`) to one safe keyword for the panel. */
function sanitizeCursor(raw: unknown): string {
  if (typeof raw !== "string" || raw.length === 0) return "default";
  const last = raw.split(",").pop()?.trim().toLowerCase() ?? "default";
  return SAFE_CURSOR_KEYWORDS.has(last) ? (last === "auto" ? "default" : last) : "default";
}

/** One coalesced input event from the panel. Mouse/wheel coords are NORMALIZED [0,1] of the streamed frame. */
export interface TakeoverInputEvent {
  readonly type: "mouse" | "wheel" | "key";
  /** mouse: pointer transition. */
  readonly action?: "move" | "down" | "up";
  /** mouse/wheel: normalized [0,1] position within the streamed frame. */
  readonly nx?: number;
  readonly ny?: number;
  readonly button?: "left" | "right" | "middle";
  readonly clickCount?: number;
  /** wheel: scroll deltas (CSS px). */
  readonly deltaX?: number;
  readonly deltaY?: number;
  /** key: key transition. */
  readonly keyAction?: "down" | "up" | "char";
  readonly key?: string;
  readonly code?: string;
  readonly text?: string;
  readonly modifiers?: number;
}

/** The credential-safe attributes the in-page reporter observes on a focused field (NEVER a value). */
export interface TakeoverFocusReport {
  readonly type?: string;
  readonly name?: string;
  readonly id?: string;
  readonly autocomplete?: string;
  readonly inputmode?: string;
}

/** Safe page-observed signals the session provider turns into human-action-log entries. */
export interface TakeoverReporterHandlers {
  onNavigation?(url: string): void;
  onFocus?(field: TakeoverFocusReport): void;
  onBlur?(): void;
  onClick?(descriptor: string): void;
  onSubmit?(fieldNames: readonly string[]): void;
  onFieldEdit?(name: string): void;
  onScroll?(): void;
  /**
   * The ACTIVE tab's main-frame loading state flipped (nav-start → true, load/stop → false). Derived from CDP
   * load lifecycle events, so it is precise for the active tab even when the page navigates itself (link click,
   * in-page redirect). The stamped `loading` on the frame carries the same truth; this hook lets the authority
   * react (e.g. keep the strip's active chip's spinner in exact sync).
   */
  onLoadingChange?(loading: boolean): void;
  /**
   * A download started / finished on the take-over page (credential-agnostic: filename + state, no byte
   * progress). The authority renders a download shelf from this — a real browser's shelf, headless.
   */
  onDownload?(info: TakeoverDownload): void;
}

export interface CdpTakeoverStartOptions {
  readonly onFrame: (frame: TakeoverScreencastFrame) => void;
  readonly handlers?: TakeoverReporterHandlers;
  readonly quality?: number;
  readonly maxWidth?: number;
  readonly maxHeight?: number;
  /**
   * How often, in milliseconds, to re-send the current view of a still page. The browser sends a screencast
   * frame only when the page changes, so a still page would show one frame and then nothing. On each tick,
   * when no frame has been sent for at least this long, the current view is captured with
   * `Page.captureScreenshot` and sent as a frame; a page that animates still streams faster than this.
   * Clamped to 0-2000. Default `100` (at least about 10 frames a second). 0 or `reporterOnly` turns it off.
   */
  readonly heartbeatIntervalMs?: number;
  /**
   * Asked before each heartbeat capture; return false to skip that capture. Return false while a password or
   * other credential field has focus, so no screenshot of it is taken. It does not affect the frames the
   * browser sends when the page changes. When absent, every heartbeat tick captures.
   */
  readonly shouldEmitHeartbeat?: () => boolean;
  /**
   * Open the channel without pixels. The in-page reporter and the navigation, download and security
   * subscriptions are set up and call `handlers` as usual (navigations, clicks, and submits with field names
   * only, never values), but no JPEG screencast starts and there is no heartbeat, so `onFrame` is never
   * called. Use it when the person sees the browser another way, such as over VNC, and you only need the
   * reported actions.
   * Default `false`: the screencast streams frames to `onFrame`.
   */
  readonly reporterOnly?: boolean;
}

/** The binding the in-page reporter calls; a valid JS identifier so it can be exposed on the page's global. */
const REPORTER_BINDING = "__omegaTakeoverReport";

/**
 * The document script injected at every navigation (and evaluated once in the already-loaded page). It reports
 * ONLY credential-safe signals — element roles/text, field names, attribute flags — over {@link REPORTER_BINDING}.
 * It never reads or transmits an input's VALUE: focus/blur carry attributes, clicks carry a coarse descriptor,
 * submits carry field NAMES (password-typed fields excluded), edits carry the field name. All best-effort/guarded.
 */
const REPORTER_SCRIPT = `(() => {
  if (window.__omegaTakeoverInstalled) return;
  window.__omegaTakeoverInstalled = true;
  const send = (p) => { try { window.${REPORTER_BINDING}(JSON.stringify(p)); } catch (e) {} };
  const attr = (el, n) => { try { return (el.getAttribute(n) || ""); } catch (e) { return ""; } };
  const nameOf = (el) => attr(el, "name") || attr(el, "id") || attr(el, "aria-label");
  const descriptorOf = (el) => {
    if (!el || !el.tagName) return "";
    const role = attr(el, "role") || el.tagName.toLowerCase();
    let label = attr(el, "aria-label") || attr(el, "title") || attr(el, "name") || attr(el, "data-testid");
    if (!label && typeof el.innerText === "string") label = el.innerText.slice(0, 60);
    label = (label || "").replace(/\\s+/g, " ").trim();
    return label ? role + ' "' + label + '"' : role;
  };
  document.addEventListener("focusin", (e) => {
    const el = e.target; if (!el || !el.tagName) return;
    send({ t: "focus", type: attr(el, "type"), name: attr(el, "name"), id: attr(el, "id"), autocomplete: attr(el, "autocomplete"), inputmode: attr(el, "inputmode") });
  }, true);
  document.addEventListener("focusout", () => send({ t: "blur" }), true);
  document.addEventListener("click", (e) => {
    let el = e.target;
    try { if (el && el.closest) el = el.closest('a,button,[role],input,select,textarea,label,summary') || el; } catch (x) {}
    send({ t: "click", target: descriptorOf(el) });
  }, true);
  document.addEventListener("submit", (e) => {
    const form = e.target; const names = [];
    try { for (const el of form.elements) { const t = (attr(el, "type") || "").toLowerCase(); const n = attr(el, "name") || attr(el, "id"); if (n && t !== "password") names.push(n); } } catch (x) {}
    send({ t: "submit", fields: names });
  }, true);
  document.addEventListener("input", (e) => { const el = e.target; if (el && el.tagName) send({ t: "edit", name: nameOf(el) }); }, true);
  let lastScroll = 0;
  document.addEventListener("scroll", () => { const now = Date.now(); if (now - lastScroll > 400) { lastScroll = now; send({ t: "scroll" }); } }, true);
})();`;

/**
 * Windows virtual-key codes for the non-printable keys a login/browse flow needs — Chromium fires their
 * default action (submit, delete, move caret, tab focus) only when the keydown carries a VK code. Letters and
 * digits get theirs from {@link letterOrDigitCode}; other printable characters need none (they insert via `text`).
 */
const KEY_VIRTUAL_CODES: Readonly<Record<string, number>> = {
  Enter: 13,
  Tab: 9,
  Backspace: 8,
  Delete: 46,
  Escape: 27,
  // Space carries VK 32 so a keydown runs Blink's default page-scroll (Space ↓ a viewport, Shift+Space ↑) when
  // no editable element is focused — it still inserts a space via `text` when a field IS focused, like a real
  // browser. `key` is a single space (" "); `code` is "Space" (both mapped so either arrives correctly).
  " ": 32,
  Space: 32,
  Spacebar: 32,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Home: 36,
  End: 35,
  PageUp: 33,
  PageDown: 34,
  Shift: 16,
  Control: 17,
  Alt: 18,
  Meta: 91
};

/**
 * The virtual-key code of a letter or digit key. Chromium finds select all, copy, cut, paste, undo and redo by it, so
 * without one a Ctrl shortcut does nothing. The character decides (A is A on every Latin layout); a letter that is
 * not Latin (a Cyrillic keyboard) goes by the place of its key, as in a browser of the person's own.
 */
function letterOrDigitCode(key: string, code: string | undefined): number | undefined {
  if (/^[a-z0-9]$/i.test(key)) return key.toUpperCase().charCodeAt(0);
  return /^\p{L}$/u.test(key) && code !== undefined && /^(?:Key[A-Z]|Digit[0-9])$/.test(code) ? code.charCodeAt(code.length - 1) : undefined;
}

/** CDP modifier bits. */
const CTRL = 2;
const META = 4;
/** Alt, Ctrl or Meta: with one of them a key is a shortcut and types nothing. */
const SHORTCUT = 1 | CTRL | META;
/** A, C, V, X and Z: on a Mac they are pressed with Cmd, in Chromium on Linux and Windows with Ctrl. */
const EDITING_KEYS: ReadonlySet<number> = new Set([65, 67, 86, 88, 90]);

/**
 * A live take-over channel bound to one Playwright page AT A TIME. Construct once per take-over window;
 * `start()` opens the screencast + reporter on the active page, `retarget()` MOVES the screencast+input to a
 * newly-activated tab (stop on the old target, start on the new one) preserving the heartbeat / mask / frame
 * sink, `dispatch()` drives input on the current target, `stop()` tears everything down. Not reusable after
 * `stop()`.
 */
export class CdpTakeoverChannel {
  /** The page the screencast + input are CURRENTLY bound to. Swapped by {@link retarget} on a tab switch. */
  private currentPage: Page;
  private session: CDPSession | undefined;
  /** The start options, retained so {@link retarget} can re-open the screencast on a new target identically. */
  private startOptions: CdpTakeoverStartOptions | undefined;
  private seq = 0;
  private stopped = false;
  /** The last Enter pressed got its text from this channel: a `char` for it is a second one. */
  private enterTyped = false;
  private onMac: Promise<boolean> | undefined;
  /** The steady-cadence heartbeat timer (fills the gaps between change-driven screencast frames). */
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private heartbeatIntervalMs = 100;
  /** True while a heartbeat `captureScreenshot` is in flight, so overlapping ticks don't stack captures. */
  private heartbeatBusy = false;
  /** Wall time of the last frame we emitted (screencast OR heartbeat). The heartbeat only fires when this is stale. */
  private lastEmitAt = 0;
  /** Last CSS cursor under the human's pointer (updated on move dispatch, stamped on every emitted frame). */
  private lastCursor = "default";
  /** Active-tab chrome state, kept fresh from CDP and stamped on every frame (re-seeded per target on retarget). */
  private lastLoading = false;
  private lastCanGoBack = false;
  private lastCanGoForward = false;
  private lastSecurity: string | undefined;
  /** The current target's main-frame id, so per-frame load lifecycle events can be filtered to the main frame. */
  private mainFrameId: string | undefined;
  /**
   * The mouse buttons currently held down, so a drag (down → move → up) carries the CDP `buttons` bitmask on
   * every `mouseMoved`. Without it Chromium treats each move as a plain hover — no text-selection, no drag,
   * no slider drag. Cleared on `up` and on `stop`; a stuck button (a lost `up`) is released before the next `down`.
   */
  private readonly pressedButtons = new Set<"left" | "right" | "middle">();
  /** JPEG quality reused by the heartbeat capture so its frames match the screencast's. */
  private streamQuality = 70;
  private shouldEmitHeartbeat: (() => boolean) | undefined;
  /** SERIALIZE retargets: overlapping tab switches must not interleave a detach with an open on another page. */
  private retargetChain: Promise<void> = Promise.resolve();
  /** The most-recently-requested target; the chain always converges to this (intermediate switches collapse). */
  private pendingTarget: Page | undefined;
  /** How the current target reports downloads; disposed with its session. */
  private downloadEvents: TakeoverDownloadEvents | undefined;

  constructor(page: Page) {
    this.currentPage = page;
  }

  /** True once a screencast is running (used by the provider to answer "can this page screencast?"). */
  get active(): boolean {
    return this.session !== undefined && !this.stopped;
  }

  /** The page the screencast + input are currently bound to (the active tab). */
  get page(): Page {
    return this.currentPage;
  }

  /**
   * Open the CDP session on the active page, install the credential-safe reporter (for the current + future
   * documents), subscribe to main-frame navigations, and start the JPEG screencast + the steady heartbeat.
   * Each incoming frame is ACKED (mandatory) and re-emitted via `onFrame`. Throws on a non-Chromium page (no
   * CDP) — the caller falls back to V1. Idempotent while a session is already open.
   */
  async start(options: CdpTakeoverStartOptions): Promise<void> {
    if (this.session !== undefined) {
      return;
    }
    this.startOptions = options;
    // Crisp-in-a-large-panel defaults: quality 70, up to 1440×900 (capped by the live viewport — never upscales).
    this.streamQuality = clampInt(options.quality ?? 70, 1, 100);
    this.shouldEmitHeartbeat = options.shouldEmitHeartbeat;
    await this.openSessionOn(this.currentPage);

    // CONTINUOUS CADENCE: the screencast alone freezes on a static page (frames fire only on visual change).
    // A steady tick re-captures the current view whenever the screencast has been quiet, so the panel keeps
    // showing a live surface. Disabled with heartbeatIntervalMs <= 0. The timer survives a retarget (it reads
    // the live `this.session` + `this.currentPage`), so the new target keeps the same cadence. Skipped entirely
    // in reporter-only mode (VNC tier): there is no framebuffer to keep live, only the safe reporter.
    this.heartbeatIntervalMs = options.reporterOnly === true ? 0 : clampInt(options.heartbeatIntervalMs ?? 100, 0, 2000);
    if (this.heartbeatIntervalMs > 0) {
      this.heartbeatTimer = setInterval(() => {
        void this.emitHeartbeatFrame();
      }, this.heartbeatIntervalMs);
      // Never keep the process alive for the heartbeat alone (mirrors the SSE keep-alive convention).
      this.heartbeatTimer.unref?.();
    }
  }

  /**
   * RE-POINT the take-over to a newly-activated tab: stop the screencast + detach the CDP session on the old
   * target and open a fresh one on `page`, reusing the SAME frame sink / reporter handlers / heartbeat / mask
   * gate. Frames then reflect the new tab; `dispatch()` drives it. A no-op after `stop()` or before `start()`.
   * The seq counter is continuous across the switch (the panel treats it as one ongoing stream).
   *
   * SERIALIZED: rapid tab switches (activate, then a popup auto-activates) queue behind one another so a detach
   * on tab A never interleaves with an open on tab B. The chain converges to the LAST requested target, so
   * intermediate switches collapse. Callers await the returned promise (or {@link settle}) to know the
   * screencast + input are bound to the new tab before driving it.
   */
  async retarget(page: Page): Promise<void> {
    if (this.stopped || this.startOptions === undefined) {
      return;
    }
    this.pendingTarget = page;
    this.retargetChain = this.retargetChain.then(() => this.drainRetarget());
    await this.retargetChain;
  }

  /** Resolve once every queued retarget has applied — the screencast+input are bound to the latest target. */
  async settle(): Promise<void> {
    await this.retargetChain;
  }

  /** Apply the latest pending target (called serially off the retarget chain). Collapses stale intermediates. */
  private async drainRetarget(): Promise<void> {
    const target = this.pendingTarget;
    if (this.stopped || this.startOptions === undefined || target === undefined) {
      return;
    }
    this.pendingTarget = undefined;
    if (target === this.currentPage && this.session !== undefined) {
      return; // already bound to this target — nothing to move.
    }
    this.currentPage = target;
    await this.closeSessionOnly();
    if (this.stopped) {
      return;
    }
    await this.openSessionOn(target);
  }

  /**
   * Open a CDP session on `page` and wire the reporter + navigation + screencast handlers from the stored
   * start options. Shared by {@link start} and {@link retarget}. Throws on a non-Chromium page (no CDP).
   */
  private async openSessionOn(page: Page): Promise<void> {
    const options = this.startOptions;
    if (options === undefined) {
      return;
    }
    const context = page.context();
    if (typeof context.newCDPSession !== "function") {
      throw new Error("CDP take-over requires a Chromium page (newCDPSession is unavailable on this engine).");
    }
    const session = await context.newCDPSession(page);
    this.session = session;
    await session.send("Page.enable");
    await session.send("Runtime.enable");

    const handlers = options.handlers ?? {};

    // ── ACTIVE-TAB CHROME STATE ──────────────────────────────────────────────
    // Re-seed per target: a switched-to tab starts from a clean (not-loading) baseline; the load lifecycle and
    // the history/security queries below repopulate it for THIS page. Because retarget() re-runs openSessionOn,
    // the whole active-tab-state subscription follows the tab switch automatically.
    this.lastLoading = false;
    this.lastCanGoBack = false;
    this.lastCanGoForward = false;
    this.lastSecurity = undefined;
    this.mainFrameId = undefined;
    // Learn the main frame id up front so per-frame load events can be filtered to the top document.
    void session
      .send("Page.getFrameTree")
      .then((r) => {
        const id = (r as { frameTree?: { frame?: { id?: string } } }).frameTree?.frame?.id;
        if (!this.stopped && this.session === session && typeof id === "string") this.mainFrameId = id;
      })
      .catch(() => undefined);

    // The page-load throbber/progress truth: main-frame nav-start → loading, load/stop → done. `loadEventFired`
    // is page-level (main frame); the frame-scoped start/stop events are filtered to the main frame so a
    // sub-frame/ad load never flips the top-level indicator.
    const setLoading = (loading: boolean): void => {
      if (this.stopped || this.session !== session) return;
      if (this.lastLoading !== loading) {
        this.lastLoading = loading;
        this.startOptions?.handlers?.onLoadingChange?.(loading);
      }
      this.refreshNavHistory(session); // history depth can change on load start (a new entry) or finish.
    };
    session.on("Page.frameStartedLoading", (e: { frameId?: string }) => {
      if (this.isMainFrame(e?.frameId)) setLoading(true);
    });
    session.on("Page.frameStoppedLoading", (e: { frameId?: string }) => {
      if (this.isMainFrame(e?.frameId)) setLoading(false);
    });
    session.on("Page.loadEventFired", () => setLoading(false));

    // Connection security for the real lock (not a scheme guess). Best-effort: `Security.enable` + whichever
    // change event this Chromium emits; a page that never reports one keeps `undefined` (panel falls back to scheme).
    session.send("Security.enable").catch(() => undefined);
    session.on("Security.visibleSecurityStateChanged", (e: { visibleSecurityState?: { securityState?: unknown } }) =>
      this.setSecurity(session, e?.visibleSecurityState?.securityState)
    );
    session.on("Security.securityStateChanged", (e: { securityState?: unknown }) => this.setSecurity(session, e?.securityState));

    // Downloads: Playwright's own `download` event on this page reports begin and the outcome, so the panel can
    // show a shelf. The channel never sends `Browser.setDownloadBehavior`: it would replace where the browser
    // saves files, with no way to restore it (takeover-downloads.ts).
    this.downloadEvents?.dispose();
    this.downloadEvents = listenForTakeoverDownloads({
      page,
      emit: (info) => {
        if (this.stopped || this.session !== session) return;
        this.startOptions?.handlers?.onDownload?.(info);
      }
    });
    // Layer (a) of the credential mask + the human-action reporter: a document script that reports ONLY safe
    // signals over a CDP binding. Installed for future documents AND evaluated once in the already-loaded page.
    await session.send("Runtime.addBinding", { name: REPORTER_BINDING });
    await session.send("Page.addScriptToEvaluateOnNewDocument", { source: REPORTER_SCRIPT });
    await session.send("Runtime.evaluate", { expression: REPORTER_SCRIPT }).catch(() => undefined);
    session.on("Runtime.bindingCalled", (event: { name?: string; payload?: string }) => {
      if (event.name !== REPORTER_BINDING || typeof event.payload !== "string") {
        return;
      }
      this.dispatchReport(event.payload, handlers);
    });

    // Full navigations (host+path) come from CDP, not the in-page script (which can't see cross-document nav).
    // A freshly-targeted tab fires this for its current document, so a followed popup's landing url is logged.
    // The main-frame commit also (re-)learns the frame id and refreshes the back/forward availability.
    session.on("Page.frameNavigated", (event: { frame?: { id?: string; parentId?: string; url?: string } }) => {
      const frame = event.frame;
      if (frame?.parentId !== undefined) {
        return; // a sub-frame navigation — not the top-level document.
      }
      if (typeof frame?.id === "string") {
        this.mainFrameId = frame.id;
      }
      if (typeof frame?.url === "string" && frame.url.length > 0) {
        handlers.onNavigation?.(frame.url);
      }
      this.refreshNavHistory(session);
    });

    session.on("Page.screencastFrame", (event: { data: string; sessionId: number; metadata?: { deviceWidth?: number; deviceHeight?: number; offsetTop?: number } }) => {
      // ACK FIRST, unconditionally — Chromium stalls the whole screencast if a frame is not acked.
      session.send("Page.screencastFrameAck", { sessionId: event.sessionId }).catch(() => undefined);
      if (this.stopped || this.session !== session) {
        return; // a frame from a session we've since retargeted away from — drop it.
      }
      this.seq += 1;
      this.lastEmitAt = Date.now();
      options.onFrame({
        seq: this.seq,
        format: "jpeg",
        base64: event.data,
        width: Math.round(event.metadata?.deviceWidth ?? 0),
        height: Math.round(event.metadata?.deviceHeight ?? 0),
        offsetTop: Math.round(event.metadata?.offsetTop ?? 0),
        ...this.chromeStateStamp()
      });
    });

    // REPORTER-ONLY (VNC tier): everything above (reporter binding, navigation/download/security subscriptions)
    // is wired, but NO screencast is started — the human's pixels come over their own noVNC WS, not CDP. The
    // frame handler above simply never fires without an active screencast.
    if (options.reporterOnly !== true) {
      await session.send("Page.startScreencast", {
        format: "jpeg",
        quality: this.streamQuality,
        maxWidth: clampInt(options.maxWidth ?? 1440, 1, 4096),
        maxHeight: clampInt(options.maxHeight ?? 900, 1, 4096),
        everyNthFrame: 1
      });
    }
    // Seed the initial back/forward availability for this target (a switched-to tab already has history).
    this.refreshNavHistory(session);
  }

  /** The active-tab chrome state stamped on every emitted frame (cursor + loading + history + security). */
  private chromeStateStamp(): Pick<TakeoverScreencastFrame, "cursor" | "loading" | "canGoBack" | "canGoForward" | "security"> {
    return {
      cursor: this.lastCursor,
      loading: this.lastLoading,
      canGoBack: this.lastCanGoBack,
      canGoForward: this.lastCanGoForward,
      ...(this.lastSecurity !== undefined ? { security: this.lastSecurity } : {})
    };
  }

  /** True iff `frameId` is the current target's main frame (or the main frame isn't known yet — best-effort). */
  private isMainFrame(frameId: string | undefined): boolean {
    return typeof frameId === "string" && (this.mainFrameId === undefined || frameId === this.mainFrameId);
  }

  /** Refresh the ACTIVE tab's back/forward availability from `Page.getNavigationHistory` (fire-and-forget). */
  private refreshNavHistory(session: CDPSession): void {
    void session
      .send("Page.getNavigationHistory")
      .then((r) => {
        if (this.stopped || this.session !== session) return;
        const hist = r as { currentIndex?: number; entries?: unknown[] };
        const index = typeof hist.currentIndex === "number" ? hist.currentIndex : 0;
        const length = Array.isArray(hist.entries) ? hist.entries.length : 0;
        this.lastCanGoBack = index > 0;
        this.lastCanGoForward = index < length - 1;
      })
      .catch(() => undefined);
  }

  /** Cache the ACTIVE tab's connection-security keyword (sanitized to a small safe set). */
  private setSecurity(session: CDPSession, raw: unknown): void {
    if (this.stopped || this.session !== session) return;
    const value = sanitizeSecurity(raw);
    if (value !== undefined) {
      this.lastSecurity = value;
    }
  }

  /** Stop the screencast + detach the CURRENT session only (keeps the heartbeat timer + stored options alive). */
  private async closeSessionOnly(): Promise<void> {
    const session = this.session;
    this.session = undefined;
    this.downloadEvents?.dispose();
    this.downloadEvents = undefined;
    if (session === undefined) {
      return;
    }
    await session.send("Page.stopScreencast").catch(() => undefined);
    await session.detach().catch(() => undefined);
  }

  /** Attached native pages have no Playwright viewport; use live CSS metrics, never an invented size. */
  private async resolveViewport(session: CDPSession): Promise<{ width: number; height: number } | undefined> {
    const viewport = this.currentPage.viewportSize();
    if (viewport !== null) return viewport;
    const metrics = await session.send("Page.getLayoutMetrics").catch(() => undefined);
    const cssViewport = metrics?.cssLayoutViewport;
    if (cssViewport === undefined || !Number.isFinite(cssViewport.clientWidth) || !Number.isFinite(cssViewport.clientHeight) ||
      cssViewport.clientWidth <= 0 || cssViewport.clientHeight <= 0) {
      return undefined; // A closing/navigating target may not provide usable geometry yet.
    }
    return { width: cssViewport.clientWidth, height: cssViewport.clientHeight };
  }

  /**
   * One heartbeat tick: when the change-driven screencast has been silent for a full interval, grab the current
   * view via `Page.captureScreenshot` and emit it as a frame — so a static page still streams at a steady floor.
   * Skips when a real frame arrived recently (no gap to fill), when a capture is already in flight, or when the
   * mask gate refuses (credential field focused). Best-effort: a failed capture is swallowed, never stalls.
   */
  private async emitHeartbeatFrame(): Promise<void> {
    const session = this.session;
    const onFrame = this.startOptions?.onFrame;
    if (session === undefined || onFrame === undefined || this.stopped || this.heartbeatBusy) {
      return;
    }
    if (Date.now() - this.lastEmitAt < this.heartbeatIntervalMs) {
      return; // the screencast is keeping the cadence — no synthetic frame needed.
    }
    if (this.shouldEmitHeartbeat !== undefined && !this.shouldEmitHeartbeat()) {
      return; // masked (credential focus): do not capture the current view at all.
    }
    this.heartbeatBusy = true;
    try {
      const viewport = await this.resolveViewport(session);
      if (viewport === undefined || this.stopped || this.session !== session) return;
      const shot = (await session.send("Page.captureScreenshot", {
        format: "jpeg",
        quality: this.streamQuality
      })) as { data?: string };
      if (this.stopped || this.session !== session || typeof shot.data !== "string" || shot.data.length === 0) {
        return; // stopped, retargeted away, or an empty capture — drop it.
      }
      if (Date.now() - this.lastEmitAt < this.heartbeatIntervalMs) {
        return; // a real screencast frame raced in while we were capturing — drop the stale synthetic one.
      }
      this.seq += 1;
      this.lastEmitAt = Date.now();
      onFrame({ seq: this.seq, format: "jpeg", base64: shot.data, width: viewport.width, height: viewport.height, offsetTop: 0, ...this.chromeStateStamp() });
    } catch {
      /* a transient capture failure must never break the stream */
    } finally {
      this.heartbeatBusy = false;
    }
  }

  /**
   * Dispatch one panel input event to the live page over CDP `Input.dispatch*`. Normalized [0,1] mouse/wheel
   * coordinates are scaled to the live CSS viewport here. Silently no-ops when the channel is stopped or the
   * event is malformed (the authority above has already gated this to an open take-over window).
   */
  async dispatch(evt: TakeoverInputEvent): Promise<void> {
    const session = this.session;
    if (session === undefined || this.stopped) {
      return;
    }
    if (evt.type === "mouse" || evt.type === "wheel") {
      const viewport = await this.resolveViewport(session);
      if (viewport === undefined || this.stopped || this.session !== session) return;
      const x = clamp01(evt.nx ?? 0) * viewport.width;
      const y = clamp01(evt.ny ?? 0) * viewport.height;
      const modifiers = clampInt(evt.modifiers ?? 0, 0, 15);
      if (evt.type === "wheel") {
        // Modifiers carried so Ctrl/Cmd+wheel (zoom) and Shift+wheel (vertical→horizontal) behave like a real browser.
        await session.send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x,
          y,
          deltaX: numberOr(evt.deltaX, 0),
          deltaY: numberOr(evt.deltaY, 0),
          modifiers
        }).catch(() => undefined);
        return;
      }
      const button = evt.button ?? "left";
      if (evt.action === "down") {
        // Safety net: a still-pressed button before a new 'down' means an 'up' was lost (pointer left the frame).
        // Release it first — at the current coords — so the page can never wedge with a stuck button.
        if (this.pressedButtons.has(button)) {
          this.pressedButtons.delete(button);
          await session.send("Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x,
            y,
            button,
            buttons: this.pressedButtonsMask(),
            clickCount: 1,
            modifiers
          }).catch(() => undefined);
        }
        this.pressedButtons.add(button);
      } else if (evt.action === "up") {
        this.pressedButtons.delete(button);
      }
      const type = evt.action === "down" ? "mousePressed" : evt.action === "up" ? "mouseReleased" : "mouseMoved";
      // `buttons` is the pressed-button bitmask AFTER this transition (down: includes it; up: excludes it; move:
      // whatever is held). A held button on a `mouseMoved` is what makes Chromium treat the move as a DRAG —
      // extending a text selection, dragging a slider, or a drag-and-drop — instead of a plain hover.
      await session.send("Input.dispatchMouseEvent", {
        type,
        x,
        y,
        button: evt.action === "move" ? "none" : button,
        buttons: this.pressedButtonsMask(),
        clickCount: evt.action === "move" ? 0 : clampInt(evt.clickCount ?? 1, 1, 3),
        modifiers
      }).catch(() => undefined);
      // Natural cursor: after a move, read the CSS cursor of the element under the pointer so frames can shape
      // the real OS cursor (hand over links, I-beam over inputs…). Fire-and-forget — never delays input; the
      // result rides the NEXT frame. document.elementFromPoint uses CSS px, matching the dispatch coords.
      if (evt.action === "move") {
        void session
          .send("Runtime.evaluate", {
            expression: `(()=>{try{var e=document.elementFromPoint(${Math.round(x)},${Math.round(y)});return e?getComputedStyle(e).cursor:'default';}catch(_){return 'default';}})()`,
            returnByValue: true
          })
          .then((r) => {
            const value = (r as { result?: { value?: unknown } }).result?.value;
            if (!this.stopped && this.session === session) this.lastCursor = sanitizeCursor(value);
          })
          .catch(() => undefined);
      }
      return;
    }
    // key
    const type = evt.keyAction === "up" ? "keyUp" : evt.keyAction === "char" ? "char" : "keyDown";
    // Chromium inserts a character on a keyDown only when `text` is set; navigation/edit keys (Enter, Tab,
    // Backspace, arrows…) and shortcuts (Ctrl+A) need a virtual-key code to fire their default action. Supply both
    // so typing AND control keys drive the page faithfully.
    const namedKey = evt.key !== undefined ? KEY_VIRTUAL_CODES[evt.key] : undefined;
    const virtualKey = namedKey ?? (evt.key !== undefined ? letterOrDigitCode(evt.key, evt.code) : undefined);
    let modifiers = clampInt(evt.modifiers ?? 0, 0, 15);
    // Cmd of the person's Mac is Ctrl for a browser that runs on Linux or Windows.
    if (virtualKey !== undefined && EDITING_KEYS.has(virtualKey) && (modifiers & (CTRL | META)) === META) {
      const onMac = await this.browserIsOnMac(session);
      if (this.stopped || this.session !== session) return;
      if (!onMac) modifiers = (modifiers & ~META) | CTRL;
    }
    let text = type !== "keyUp" && typeof evt.text === "string" ? evt.text : "";
    // Enter fires a key press, and so sends a form or begins a line, only when its keyDown carries its text. A caller
    // that sends that text itself, on the keyDown or in a `char` of its own, still gets one key press and not two.
    if (type === "keyDown" || (type === "keyUp" && evt.key === "Enter")) this.enterTyped = false;
    if (evt.key === "Enter" && type === "keyDown" && text === "" && (modifiers & SHORTCUT) === 0) {
      text = "\r";
      this.enterTyped = true;
    } else if (type === "char" && this.enterTyped && /^[\r\n]+$/.test(text)) {
      this.enterTyped = false;
      return;
    }
    await session.send("Input.dispatchKeyEvent", {
      type,
      ...(evt.key !== undefined ? { key: evt.key } : {}),
      ...(evt.code !== undefined ? { code: evt.code } : {}),
      ...(text !== "" ? { text, unmodifiedText: text } : {}),
      ...(virtualKey !== undefined ? { windowsVirtualKeyCode: virtualKey } : {}),
      // Not for a letter or digit: a browser window on a Mac reads this number as another key there (V as keypad 4).
      ...(namedKey !== undefined ? { nativeVirtualKeyCode: namedKey } : {}),
      modifiers
    }).catch(() => undefined);
  }

  /** Whether the browser itself runs on a Mac, where Cmd stays Cmd. Asked once, at the first Cmd shortcut. */
  private browserIsOnMac(session: CDPSession): Promise<boolean> {
    this.onMac ??= session.send("Browser.getVersion").then(
      (version) => /Macintosh/.test(String((version as { userAgent?: unknown } | undefined)?.userAgent)),
      () => false
    );
    return this.onMac;
  }

  /**
   * Abort the ACTIVE tab's in-flight load (the Stop button that replaces Reload while loading) via
   * `Page.stopLoading`. Optimistically flips the cached loading state to false + fires `onLoadingChange` so the
   * panel's Stop→Reload swap is instant (Chromium won't emit a `load` event for a stopped navigation). No-op
   * when the channel is stopped or unbound.
   */
  async stopLoading(): Promise<void> {
    const session = this.session;
    if (session === undefined || this.stopped) {
      return;
    }
    await session.send("Page.stopLoading").catch(() => undefined);
    if (this.lastLoading) {
      this.lastLoading = false;
      this.startOptions?.handlers?.onLoadingChange?.(false);
    }
  }

  /** The bitmask of currently-held mouse buttons (left=1, right=2, middle=4) for CDP `buttons`. */
  private pressedButtonsMask(): number {
    let mask = 0;
    if (this.pressedButtons.has("left")) mask |= 1;
    if (this.pressedButtons.has("right")) mask |= 2;
    if (this.pressedButtons.has("middle")) mask |= 4;
    return mask;
  }

  /** Stop the screencast (+ heartbeat) and detach the CDP session. Idempotent; swallows teardown errors. */
  async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.startOptions = undefined;
    // Drop any held-button state so a re-created channel never inherits a phantom pressed button.
    this.pressedButtons.clear();
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    await this.closeSessionOnly();
  }

  /** How the current target reports downloads (`playwright` or `none`); `undefined` with no session. */
  get downloadEventSource(): TakeoverDownloadEvents["source"] | undefined {
    return this.downloadEvents?.source;
  }

  /** Parse one credential-safe reporter payload and fan it out to the handlers. Never throws. */
  private dispatchReport(payload: string, handlers: TakeoverReporterHandlers): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      return;
    }
    switch (msg["t"]) {
      case "focus":
        handlers.onFocus?.({
          ...(typeof msg["type"] === "string" ? { type: msg["type"] } : {}),
          ...(typeof msg["name"] === "string" ? { name: msg["name"] } : {}),
          ...(typeof msg["id"] === "string" ? { id: msg["id"] } : {}),
          ...(typeof msg["autocomplete"] === "string" ? { autocomplete: msg["autocomplete"] } : {}),
          ...(typeof msg["inputmode"] === "string" ? { inputmode: msg["inputmode"] } : {})
        });
        return;
      case "blur":
        handlers.onBlur?.();
        return;
      case "click":
        if (typeof msg["target"] === "string") handlers.onClick?.(msg["target"]);
        return;
      case "submit":
        handlers.onSubmit?.(Array.isArray(msg["fields"]) ? (msg["fields"] as unknown[]).filter((f): f is string => typeof f === "string") : []);
        return;
      case "edit":
        if (typeof msg["name"] === "string") handlers.onFieldEdit?.(msg["name"]);
        return;
      case "scroll":
        handlers.onScroll?.();
        return;
      default:
        return;
    }
  }
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function clampInt(value: number, min: number, max: number): number {
  const n = Math.round(Number.isFinite(value) ? value : min);
  return n < min ? min : n > max ? max : n;
}

function numberOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Safe connection-security keywords for the panel's lock (a custom/unknown state falls back to "unknown"). */
const SAFE_SECURITY_STATES: ReadonlySet<string> = new Set(["secure", "insecure", "neutral", "unknown", "info"]);

/** Reduce a CDP security state to one safe keyword; `insecure-broken`/`insecure` collapse to "insecure". */
function sanitizeSecurity(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  const value = raw.toLowerCase();
  if (value.startsWith("insecure")) return "insecure";
  return SAFE_SECURITY_STATES.has(value) ? value : "unknown";
}

// V2 INTERACTIVE-TAKEOVER — the session provider's take-over AUTHORITY, unit-tested against a fake CDP page
// (deterministic, no real browser): the fail-closed input/stream gate, the credential frame mask + the single
// credential_masked marker, the credential-safe human-action log folded into the receipt, and lazy
// start/stop of the screencast on first/last subscriber.

import { describe, expect, it } from "vitest";
import { createInMemoryBrowserArtifactSink, type BrowserEvent, type BrowserSession } from "@omega/core";
import { createPlaywrightBrowserSessionProvider, type BrowserPageSource, type BrowserTabInfo, type TakeoverStreamFrame } from "./session-provider.js";
import type { CdpTakeoverStartOptions, TakeoverInputEvent } from "./cdp-takeover.js";

/** A fake CDP-capable page: exposes the last screencast options so the test can drive frames + reporter signals.
 *  Carries a minimal MULTI-TAB model (V2.1) so the tab-control + frame-stamping paths can be exercised. */
function fakeCdpPage(): BrowserPageSource & {
  lastStart?: CdpTakeoverStartOptions;
  dispatched: TakeoverInputEvent[];
  screencasts: number;
  stops: number;
  set(url: string): void;
} {
  const dispatched: TakeoverInputEvent[] = [];
  interface Tab { id: string; title: string; url: string; loading?: boolean; favicon?: string }
  let counter = 0;
  let navError: string | undefined;
  const tabs: Tab[] = [{ id: "tab_0", title: "Sign in", url: "https://app.co/login", loading: false, favicon: "https://app.co/favicon.ico" }];
  let activeId = "tab_0";
  const tabsListeners = new Set<(t: BrowserTabInfo[]) => void>();
  const activeTab = (): Tab => tabs.find((t) => t.id === activeId) ?? tabs[0]!;
  const snapshot = (): BrowserTabInfo[] =>
    tabs.map((t) => ({ id: t.id, title: t.title, url: t.url, active: t.id === activeId, loading: t.loading ?? false, ...(t.favicon !== undefined ? { favicon: t.favicon } : {}) }));
  const fireTabs = (): void => {
    for (const l of tabsListeners) l(snapshot());
  };
  const self = {
    lastStart: undefined as CdpTakeoverStartOptions | undefined,
    dispatched,
    screencasts: 0,
    stops: 0,
    set(next: string) {
      activeTab().url = next;
      fireTabs();
    },
    hasPage() {
      return true;
    },
    currentUrl() {
      return activeTab().url;
    },
    async capturePng() {
      return { bytes: new TextEncoder().encode("png"), totalBytes: 3, truncated: false };
    },
    async pageText() {
      return "Please enter your password";
    },
    async pageTitle() {
      return "Sign in";
    },
    async storageState() {
      return { cookies: [], origins: [] };
    },
    canScreencast() {
      return true;
    },
    async startScreencast(options: CdpTakeoverStartOptions) {
      self.lastStart = options;
      self.screencasts += 1;
    },
    async stopScreencast() {
      self.stops += 1;
    },
    async dispatchInput(evt: TakeoverInputEvent) {
      dispatched.push(evt);
    },
    // ── MULTI-TAB (V2.1) ──
    activeTabId() {
      return activeId;
    },
    async listTabs() {
      return snapshot();
    },
    async openTab(u?: string) {
      counter += 1;
      const id = `tab_${counter}`;
      tabs.push({ id, title: "", url: u ?? "about:blank" });
      activeId = id;
      fireTabs();
      return snapshot();
    },
    async activateTab(id: string) {
      if (tabs.some((t) => t.id === id)) activeId = id;
      fireTabs();
      return snapshot();
    },
    async closeTab(id: string) {
      const idx = tabs.findIndex((t) => t.id === id);
      if (idx !== -1) {
        tabs.splice(idx, 1);
        if (activeId === id) activeId = (tabs[idx - 1] ?? tabs[0])?.id ?? "";
      }
      fireTabs();
      return snapshot();
    },
    async navigateActiveTab(u: string) {
      if (u.includes("fail")) {
        navError = "ERR_NAME_NOT_RESOLVED — couldn't load fail.example";
      } else {
        navError = undefined;
        activeTab().url = u;
      }
      fireTabs();
      return snapshot();
    },
    async tabBack() {
      return snapshot();
    },
    async tabForward() {
      return snapshot();
    },
    async tabReload() {
      return snapshot();
    },
    async tabStop() {
      activeTab().loading = false;
      fireTabs();
      return snapshot();
    },
    lastNavError() {
      return navError;
    },
    subscribeTabs(l: (t: BrowserTabInfo[]) => void) {
      tabsListeners.add(l);
      return () => tabsListeners.delete(l);
    }
  };
  return self;
}

const AGENT = { protocol: "omega-agent-process-ref/v0", id: "proc-x" } as never;

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("PlaywrightBrowserSessionProvider — interactive take-over authority", () => {
  it("keeps one opened live tab interactive through manual control and returns that exact session to the agent", async () => {
    const page = fakeCdpPage();
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: createInMemoryBrowserArtifactSink(), clock: () => 0 });
    const sessionId = "manual-live-session";
    const targetUrl = "https://app.co/work/items/42";
    const safeTargetUrl = "app.co/work/items/42";

    await provider.ensureOpen(sessionId, AGENT);
    page.set(targetUrl);
    await provider.recordNavigate(sessionId, targetUrl);

    await provider.startTakeover(sessionId, { actor: "user", reason: "manual" });
    const listed = await provider.controlTakeoverTabs(sessionId, { action: "list" });
    expect(listed.tabs).toHaveLength(1);
    expect(listed.tabs[0]).toMatchObject({ id: "tab_0", url: targetUrl, active: true });

    const frames: TakeoverStreamFrame[] = [];
    const unsubscribe = await provider.subscribeTakeoverFrames(sessionId, (frame) => frames.push(frame));
    await Promise.resolve();
    page.lastStart!.onFrame({ seq: 1, format: "jpeg", base64: "LIVE", width: 800, height: 600, offsetTop: 0 });
    expect(frames.at(-1)).toMatchObject({ activeTabId: "tab_0", url: targetUrl, masked: false, base64: "LIVE" });

    await provider.dispatchTakeoverInput(sessionId, { type: "key", keyAction: "char", text: "x" });
    expect(page.dispatched).toEqual([{ type: "key", keyAction: "char", text: "x" }]);
    await expect(provider.recordAction(sessionId, { action: "click", selector: "#agent-race" })).rejects.toMatchObject({
      code: "observation_suspended"
    });

    unsubscribe();
    const receipt = await provider.endTakeover(sessionId, { reason: "manual_return_to_omega" });
    expect(receipt.sessionId).toBe(sessionId);
    expect((await provider.getSession(sessionId)).currentUrl).toBe(safeTargetUrl);
    await expect(provider.recordAction(sessionId, { action: "click", selector: "#agent-after-return" })).resolves.toMatchObject({
      sessionId,
      url: targetUrl
    });
  });

  it("retains the login target through pause and resume instead of publishing about:blank", async () => {
    const page = fakeCdpPage();
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: createInMemoryBrowserArtifactSink(), clock: () => 0 });
    const sessionId = "login-target-session";
    const loginUrl = "https://accounts.example.test/sign-in";
    const safeLoginUrl = "accounts.example.test/sign-in";

    await provider.ensureOpen(sessionId, AGENT);
    page.set(loginUrl);
    await provider.recordNavigate(sessionId, loginUrl);
    await provider.startTakeover(sessionId, { actor: "user", reason: "login" });

    expect((await provider.getSession(sessionId)).currentUrl).toBe(safeLoginUrl);
    const listed = await provider.controlTakeoverTabs(sessionId, { action: "list" });
    expect(listed.tabs[0]).toMatchObject({ url: loginUrl, active: true });
    const startedEvent = (await provider.events(sessionId)).find((event) => event.kind === "takeover.started");
    expect(startedEvent?.url).toBe(safeLoginUrl);

    const frames: TakeoverStreamFrame[] = [];
    const unsubscribe = await provider.subscribeTakeoverFrames(sessionId, (frame) => frames.push(frame));
    await Promise.resolve();
    page.lastStart!.onFrame({ seq: 1, format: "jpeg", base64: "LOGIN", width: 800, height: 600, offsetTop: 0 });
    expect(frames.at(-1)?.url).toBe(loginUrl);
    expect(frames.at(-1)?.tabs?.[0]?.url).toBe(loginUrl);

    unsubscribe();
    const receipt = await provider.endTakeover(sessionId, { reason: "user resumed" });
    expect(receipt.sessionId).toBe(sessionId);
    expect((await provider.getSession(sessionId)).currentUrl).toBe(safeLoginUrl);
    expect(provider.consumeTakeoverResume(sessionId)?.url).toBe(safeLoginUrl);
  });

  it("FAIL-CLOSED: refuses stream subscribe + input dispatch when no take-over window is open", async () => {
    const page = fakeCdpPage();
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: createInMemoryBrowserArtifactSink(), clock: () => 0 });
    await provider.ensureOpen("t", AGENT);
    expect(provider.canStreamTakeover("t")).toBe(false);
    await expect(provider.subscribeTakeoverFrames("t", () => undefined)).rejects.toThrow(/takeover/i);
    await expect(provider.dispatchTakeoverInput("t", { type: "mouse", action: "down" })).rejects.toThrow(/takeover/i);
    expect(page.dispatched.length).toBe(0);
  });

  it("streams frames, masks credential frames + logs a credential-safe trail, folds it into the receipt", async () => {
    const page = fakeCdpPage();
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: createInMemoryBrowserArtifactSink(), clock: () => 0 });
    const rawLoginUrl = "https://app.co/login?token=SECRET#credential=HASH_CREDENTIAL";
    const rawResumeUrl = "https://app.co/feed?token=SECRET#credential=HASH_CREDENTIAL";
    const expectNoRawUrlSecrets = (value: unknown): void => {
      const serialized = JSON.stringify(value);
      expect(serialized).not.toContain("SECRET");
      expect(serialized).not.toContain("HASH_CREDENTIAL");
    };
    const durablePublications: Array<{ event: BrowserEvent; snapshot: BrowserSession }> = [];

    await provider.ensureOpen("t", AGENT);
    const unsubscribeEvents = provider.subscribeEvents((event, snapshot) => {
      if (event.kind.startsWith("takeover.")) durablePublications.push({ event, snapshot });
    });
    await provider.startTakeover("t", { actor: "user", reason: "login" });
    expect(provider.canStreamTakeover("t")).toBe(true);

    const frames: TakeoverStreamFrame[] = [];
    const unsubscribe = await provider.subscribeTakeoverFrames("t", (f) => frames.push(f));
    expect(page.screencasts).toBe(1);
    const opts = page.lastStart!;

    // A frame flows through unmasked.
    opts.onFrame({ seq: 1, format: "jpeg", base64: "AAAA", width: 800, height: 600, offsetTop: 0 });
    expect(frames.at(-1)).toMatchObject({ masked: false, base64: "AAAA" });

    // Input is forwarded (zero-retention: nothing about it is logged).
    await provider.dispatchTakeoverInput("t", { type: "mouse", action: "down", nx: 0.5, ny: 0.5 });
    expect(page.dispatched.length).toBe(1);

    // Safe page signals become human-action events.
    page.set(rawLoginUrl);
    opts.handlers?.onNavigation?.(rawLoginUrl);
    const loginSnapshot = await provider.getSession("t");
    expect(loginSnapshot.currentUrl).toBe("app.co/login");
    expectNoRawUrlSecrets(loginSnapshot);
    opts.handlers?.onClick?.('button "Sign in"');

    // A sensitive field gains focus → the mask engages: one credential_masked marker + masked frames + no
    // keystroke-derived logging.
    opts.handlers?.onFocus?.({ type: "password", name: "password" });
    opts.onFrame({ seq: 2, format: "jpeg", base64: "SECRETPIXELS", width: 800, height: 600, offsetTop: 0 });
    const maskedFrame = frames.at(-1)!;
    expect(maskedFrame.masked).toBe(true);
    expect(maskedFrame.base64).toBeUndefined(); // no JPEG of the filled password field leaves
    opts.handlers?.onFieldEdit?.("password"); // suppressed while masked
    opts.handlers?.onClick?.("something"); // suppressed while masked

    // Blur → unmask; a later navigation is recorded.
    opts.handlers?.onBlur?.();
    page.set(rawResumeUrl);
    opts.handlers?.onNavigation?.(rawResumeUrl);

    const events = await provider.events("t");
    expect(events.filter((e) => e.kind === "takeover.credential_masked").length).toBe(1);
    const humanActionEvents = events.filter((e) => e.kind === "takeover.human_action");
    // nav(login) + click(sign in) + credential_masked lands as its own event kind + nav(feed). The masked
    // fieldEdit/click were suppressed, so only the safe ones appear.
    expect(humanActionEvents.map((e) => e.data["kind"])).toEqual(["navigate", "click", "navigate"]);
    // Reporter events and their post-event session snapshots expose host + path only.
    expect(humanActionEvents[0]?.data["url"]).toBe("app.co/login");
    expect(humanActionEvents[0]?.url).toBe("app.co/login");
    expect(humanActionEvents.at(-1)?.data["url"]).toBe("app.co/feed");
    expect(humanActionEvents.at(-1)?.url).toBe("app.co/feed");
    const loginPublication = durablePublications.find(
      ({ event }) => event.kind === "takeover.human_action" && event.data["kind"] === "navigate" && event.data["url"] === "app.co/login"
    );
    expect(loginPublication?.snapshot.currentUrl).toBe("app.co/login");
    expectNoRawUrlSecrets(events.filter((e) => e.kind === "takeover.human_action" || e.kind === "takeover.credential_masked"));
    expectNoRawUrlSecrets(durablePublications);
    const beforeResume = await provider.getSession("t");
    expect(beforeResume.currentUrl).toBe("app.co/feed");
    expectNoRawUrlSecrets(beforeResume);

    // Resume: the receipt folds the full trail; the credential segment is redacted; no typed value anywhere.
    unsubscribe();
    expect(page.stops).toBe(1);
    const receipt = await provider.endTakeover("t", { reason: "resumed" });
    unsubscribeEvents();
    expect(receipt.humanActions.map((a) => a.kind)).toEqual(["navigate", "click", "credential_masked", "navigate"]);
    expect(receipt.humanActions.filter((a) => a.kind === "navigate").map((a) => a.url)).toEqual(["app.co/login", "app.co/feed"]);
    expect(receipt.humanActions.find((a) => a.kind === "credential_masked")?.redacted).toBe(true);
    expectNoRawUrlSecrets(receipt);

    // The terminal event is the durable hand-back record: it carries the same safe trail and safe resume URL.
    const endedEvent = (await provider.events("t")).find((e) => e.kind === "takeover.ended");
    const endedPublication = durablePublications.find(({ event }) => event.kind === "takeover.ended");
    expect(endedEvent?.url).toBe("app.co/feed");
    expect(endedEvent?.data["resumeUrl"]).toBe("app.co/feed");
    expect(endedEvent?.data["humanActions"]).toEqual(receipt.humanActions);
    expect(endedPublication?.event).toEqual(endedEvent);
    expect(endedPublication?.snapshot.currentUrl).toBe("app.co/feed");
    expect(endedPublication?.snapshot.events.at(-1)).toEqual(endedEvent);
    expectNoRawUrlSecrets(endedPublication);

    const resume = provider.consumeTakeoverResume("t");
    expect(resume).toEqual({ url: "app.co/feed", humanActions: receipt.humanActions });
    expectNoRawUrlSecrets(resume);
    expect((await provider.getSession("t")).currentUrl).toBe("app.co/feed");
    expectNoRawUrlSecrets(frames);
  });

  it("starts the screencast once for many subscribers and stops it when the last one leaves", async () => {
    const page = fakeCdpPage();
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: createInMemoryBrowserArtifactSink(), clock: () => 0 });
    await provider.ensureOpen("t", AGENT);
    await provider.startTakeover("t", { actor: "user" });
    const unsub1 = await provider.subscribeTakeoverFrames("t", () => undefined);
    const unsub2 = await provider.subscribeTakeoverFrames("t", () => undefined);
    expect(page.screencasts).toBe(1); // started once, shared
    unsub1();
    expect(page.stops).toBe(0); // still one subscriber
    unsub2();
    expect(page.stops).toBe(1); // last one left → stopped
  });

  it("releases authority after teardown with an honest partial receipt and retryable persistence", async () => {
    const page = fakeCdpPage();
    let locked = false;
    page.lockAgentInput = () => {
      locked = true;
    };
    page.unlockAgentInput = () => {
      locked = false;
    };
    page.canVnc = () => true;
    page.startReporter = async () => undefined;
    const streamStopStarted = deferred();
    const releaseStreamStop = deferred();
    page.stopScreencast = async () => {
      page.stops += 1;
      streamStopStarted.resolve();
      await releaseStreamStop.promise;
    };
    const reporterStopStarted = deferred();
    const releaseReporterStop = deferred();
    page.stopReporter = async () => {
      reporterStopStarted.resolve();
      await releaseReporterStop.promise;
    };
    let accepting = false;
    const persistenceAttempts: unknown[] = [];
    const provider = createPlaywrightBrowserSessionProvider({
      page,
      artifactSink: createInMemoryBrowserArtifactSink(),
      clock: () => 0,
      persistence: {
        persist: (snapshot) => {
          persistenceAttempts.push(snapshot);
          if (!accepting) throw new Error("persistence unavailable");
        }
      }
    });
    let startWasVisible = false;
    let endWasVisible = false;
    provider.subscribeEvents((event) => {
      if (event.kind === "takeover.started") startWasVisible = provider.isObservationSuspended("t-lifecycle");
      if (event.kind === "takeover.ended") endWasVisible = !provider.isObservationSuspended("t-lifecycle");
    });
    await provider.ensureOpen("t-lifecycle", AGENT);
    await provider.startTakeover("t-lifecycle", { actor: "user", reason: "login" });
    await provider.subscribeTakeoverFrames("t-lifecycle", () => undefined);
    expect(startWasVisible).toBe(true);
    expect(locked).toBe(true);

    const handBack = provider.endTakeover("t-lifecycle", { reason: "done" });
    await streamStopStarted.promise;
    expect(provider.isObservationSuspended("t-lifecycle")).toBe(true);
    expect(provider.canStreamTakeover("t-lifecycle")).toBe(false);
    expect(locked).toBe(true);
    expect((await provider.events("t-lifecycle")).some((event) => event.kind === "takeover.ended")).toBe(false);
    expect(persistenceAttempts).toHaveLength(0);

    releaseStreamStop.resolve();
    await reporterStopStarted.promise;
    expect(persistenceAttempts).toHaveLength(0);
    releaseReporterStop.resolve();
    const receipt = await handBack;
    expect(receipt).toMatchObject({
      sessionId: "t-lifecycle",
      storageStateCaptured: true,
      storageStatePersisted: false,
      partial: true
    });
    expect(receipt.handbackError).toContain("storage_state_handback_failed");
    expect(provider.isObservationSuspended("t-lifecycle")).toBe(false);
    expect(locked).toBe(false);
    expect(endWasVisible).toBe(true);
    expect((await provider.events("t-lifecycle")).some((event) => event.kind === "takeover.ended")).toBe(true);
    expect(persistenceAttempts).toHaveLength(1);

    accepting = true;
    await provider.flushPersistence();
    expect(provider.isObservationSuspended("t-lifecycle")).toBe(false);
    expect(persistenceAttempts).toHaveLength(2);
    expect(persistenceAttempts[1]).toBe(persistenceAttempts[0]);
    await expect(provider.endTakeover("t-lifecycle", { reason: "done" })).rejects.toThrow(/no active takeover/i);
  });

  it("awaits stream teardown and releases takeover authority on idempotent shutdown without fabricating an ending", async () => {
    const page = fakeCdpPage();
    const stopStarted = deferred();
    const releaseStop = deferred();
    page.stopScreencast = async () => {
      page.stops += 1;
      stopStarted.resolve();
      await releaseStop.promise;
    };
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: createInMemoryBrowserArtifactSink(), clock: () => 0 });
    await provider.ensureOpen("t-shutdown", AGENT);
    await provider.startTakeover("t-shutdown", { actor: "user", reason: "login" });
    await provider.subscribeTakeoverFrames("t-shutdown", () => undefined);

    let settled = false;
    const shutdownBarrier = provider.shutdown();
    expect(provider.shutdown()).toBe(shutdownBarrier);
    const shutdown = shutdownBarrier.then(() => {
      settled = true;
    });
    await stopStarted.promise;
    await expect(provider.dispatchTakeoverInput("t-shutdown", { type: "mouse", action: "down" })).rejects.toThrow(/not accepted/i);
    expect(settled).toBe(false);
    expect(provider.isObservationSuspended("t-shutdown")).toBe(true);
    expect((await provider.events("t-shutdown")).some((event) => event.kind === "takeover.ended")).toBe(false);

    releaseStop.resolve();
    await shutdown;
    expect(page.stops).toBe(1);
    expect(provider.isObservationSuspended("t-shutdown")).toBe(false);
    expect((await provider.events("t-shutdown")).some((event) => event.kind === "takeover.ended")).toBe(false);
    await expect(provider.endTakeover("t-shutdown")).rejects.toThrow(/not accepted/i);
  });
});

describe("PlaywrightBrowserSessionProvider — MULTI-TAB take-over control (V2.1)", () => {
  it("FAIL-CLOSED: refuses tab control when no take-over window is open", async () => {
    const page = fakeCdpPage();
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: createInMemoryBrowserArtifactSink(), clock: () => 0 });
    await provider.ensureOpen("t", AGENT);
    await expect(provider.controlTakeoverTabs("t", { action: "list" })).rejects.toThrow(/takeover/i);
    await expect(provider.controlTakeoverTabs("t", { action: "new", url: "https://x.co" })).rejects.toThrow(/takeover/i);
  });

  it("lists, opens (activates), navigates, and closes tabs while a window is open", async () => {
    const page = fakeCdpPage();
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: createInMemoryBrowserArtifactSink(), clock: () => 0 });
    await provider.ensureOpen("t", AGENT);
    await provider.startTakeover("t", { actor: "user", reason: "login" });

    const listed = await provider.controlTakeoverTabs("t", { action: "list" });
    expect(listed.tabs.length).toBe(1);
    expect(listed.tabs[0]!.active).toBe(true);
    expect(listed.activeTabId).toBe("tab_0");

    const afterNew = await provider.controlTakeoverTabs("t", { action: "new", url: "https://accounts.google.com/o/oauth2" });
    expect(afterNew.tabs.length).toBe(2);
    const active = afterNew.tabs.find((tb) => tb.active)!;
    expect(active.url).toBe("https://accounts.google.com/o/oauth2");
    expect(afterNew.activeTabId).toBe(active.id);

    const afterNav = await provider.controlTakeoverTabs("t", { action: "navigate", url: "https://accounts.google.com/signin" });
    expect(afterNav.tabs.find((tb) => tb.active)!.url).toBe("https://accounts.google.com/signin");

    // Switch back, then close the first tab.
    await provider.controlTakeoverTabs("t", { action: "activate", id: "tab_0" });
    const afterClose = await provider.controlTakeoverTabs("t", { action: "close", id: "tab_0" });
    expect(afterClose.tabs.length).toBe(1);
    expect(afterClose.tabs[0]!.active).toBe(true); // a neighbor is active

    // Bad input is rejected (before any mutation).
    await expect(provider.controlTakeoverTabs("t", { action: "activate" })).rejects.toThrow(/tab id/i);
    await expect(provider.controlTakeoverTabs("t", { action: "navigate" })).rejects.toThrow(/url/i);
  });

  it("PIGGY-BACKS tab state on frames: active id + url on every frame, full strip on the first frame + after a change", async () => {
    const page = fakeCdpPage();
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: createInMemoryBrowserArtifactSink(), clock: () => 0 });
    await provider.ensureOpen("t", AGENT);
    await provider.startTakeover("t", { actor: "user", reason: "login" });
    const frames: TakeoverStreamFrame[] = [];
    await provider.subscribeTakeoverFrames("t", (f) => frames.push(f));
    const opts = page.lastStart!;
    // Let the seeded initial strip settle (listTabs resolves on a microtask).
    await Promise.resolve();
    await Promise.resolve();

    // The FIRST frame carries the full strip + the active id + url.
    opts.onFrame({ seq: 1, format: "jpeg", base64: "AAAA", width: 800, height: 600, offsetTop: 0 });
    const first = frames.at(-1)!;
    expect(first.activeTabId).toBe("tab_0");
    expect(first.url).toBe("https://app.co/login");
    expect(first.tabs?.length).toBe(1);

    // A plain frame with NO tab change carries the active id + url but NOT the full strip again.
    opts.onFrame({ seq: 2, format: "jpeg", base64: "BBBB", width: 800, height: 600, offsetTop: 0 });
    const second = frames.at(-1)!;
    expect(second.activeTabId).toBe("tab_0");
    expect(second.tabs).toBeUndefined();

    // Open a new tab → the tab feed fires → the NEXT frame carries the fresh full strip + the new active id/url.
    await provider.controlTakeoverTabs("t", { action: "new", url: "https://popup.co/oauth" });
    opts.onFrame({ seq: 3, format: "jpeg", base64: "CCCC", width: 800, height: 600, offsetTop: 0 });
    const third = frames.at(-1)!;
    expect(third.tabs?.length).toBe(2);
    expect(third.url).toBe("https://popup.co/oauth");
    expect(third.activeTabId).not.toBe("tab_0");
  });

  it("still MASKS a credential frame per active tab while carrying tab state", async () => {
    const page = fakeCdpPage();
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: createInMemoryBrowserArtifactSink(), clock: () => 0 });
    await provider.ensureOpen("t", AGENT);
    await provider.startTakeover("t", { actor: "user", reason: "login" });
    const frames: TakeoverStreamFrame[] = [];
    await provider.subscribeTakeoverFrames("t", (f) => frames.push(f));
    const opts = page.lastStart!;

    opts.handlers?.onFocus?.({ type: "password", name: "password" });
    opts.onFrame({ seq: 1, format: "jpeg", base64: "SECRETPIXELS", width: 800, height: 600, offsetTop: 0 });
    const masked = frames.at(-1)!;
    expect(masked.masked).toBe(true);
    expect(masked.base64).toBeUndefined(); // no JPEG of the filled password leaves, even with tab state stamped
    // The credential-safe tab metadata (id + url) still rides the masked frame so the chrome stays live.
    expect(masked.activeTabId).toBe("tab_0");
  });
});

describe("PlaywrightBrowserSessionProvider — full-browser completeness (loading, history, stop, navError, downloads)", () => {
  it("stamps the ACTIVE tab's loading + canGoBack/canGoForward + security on the frame (even while masked)", async () => {
    const page = fakeCdpPage();
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: createInMemoryBrowserArtifactSink(), clock: () => 0 });
    await provider.ensureOpen("t", AGENT);
    await provider.startTakeover("t", { actor: "user", reason: "login" });
    const frames: TakeoverStreamFrame[] = [];
    await provider.subscribeTakeoverFrames("t", (f) => frames.push(f));
    const opts = page.lastStart!;

    // The CDP channel stamps chrome state on the frame; the provider copies it onto the take-over frame.
    opts.onFrame({ seq: 1, format: "jpeg", base64: "AAAA", width: 800, height: 600, offsetTop: 0, loading: true, canGoBack: true, canGoForward: false, security: "secure" });
    const frame = frames.at(-1)!;
    expect(frame).toMatchObject({ loading: true, canGoBack: true, canGoForward: false, security: "secure" });

    // Chrome state rides a MASKED frame too (it's not a credential) so the throbber/lock stay live during login.
    opts.handlers?.onFocus?.({ type: "password", name: "password" });
    opts.onFrame({ seq: 2, format: "jpeg", base64: "SECRETPIXELS", width: 800, height: 600, offsetTop: 0, loading: true, canGoBack: true, canGoForward: false });
    const maskedFrame = frames.at(-1)!;
    expect(maskedFrame.masked).toBe(true);
    expect(maskedFrame.base64).toBeUndefined();
    expect(maskedFrame).toMatchObject({ loading: true, canGoBack: true });
  });

  it("onLoadingChange reconciles the ACTIVE tab's loading into the strip", async () => {
    const page = fakeCdpPage();
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: createInMemoryBrowserArtifactSink(), clock: () => 0 });
    await provider.ensureOpen("t", AGENT);
    await provider.startTakeover("t", { actor: "user", reason: "login" });
    const frames: TakeoverStreamFrame[] = [];
    await provider.subscribeTakeoverFrames("t", (f) => frames.push(f));
    const opts = page.lastStart!;
    await Promise.resolve();
    await Promise.resolve(); // let the seeded strip settle.

    opts.handlers?.onLoadingChange?.(true);
    opts.onFrame({ seq: 1, format: "jpeg", base64: "AAAA", width: 800, height: 600, offsetTop: 0 });
    expect(frames.at(-1)?.tabs?.find((t) => t.id === "tab_0")?.loading).toBe(true);
  });

  it("supports the `stop` verb (aborts the active load) and surfaces a navError on a failed navigate", async () => {
    const page = fakeCdpPage();
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: createInMemoryBrowserArtifactSink(), clock: () => 0 });
    await provider.ensureOpen("t", AGENT);
    await provider.startTakeover("t", { actor: "user", reason: "login" });

    const stopped = await provider.controlTakeoverTabs("t", { action: "stop" });
    expect(stopped.tabs.length).toBe(1);
    expect(stopped.navError).toBeUndefined(); // stop carries no nav error

    const failed = await provider.controlTakeoverTabs("t", { action: "navigate", url: "https://fail.example/" });
    expect(failed.navError).toMatch(/ERR_NAME_NOT_RESOLVED/);

    // A subsequent OK navigate clears the error on the result.
    const ok = await provider.controlTakeoverTabs("t", { action: "navigate", url: "https://ok.co/" });
    expect(ok.navError).toBeUndefined();
  });

  it("a3-agent-browser-04: retains concurrent same-name downloads and coalesces only the same id", async () => {
    const page = fakeCdpPage();
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: createInMemoryBrowserArtifactSink(), clock: () => 0 });
    await provider.ensureOpen("t", AGENT);
    await provider.startTakeover("t", { actor: "user", reason: "export" });
    const frames: TakeoverStreamFrame[] = [];
    const unsubscribe = await provider.subscribeTakeoverFrames("t", (frame) => frames.push(frame));
    const opts = page.lastStart!;
    const first = { id: "download-1", filename: "report.csv", url: "https://app.co/report?token=SECRET#hidden" };
    const second = { ...first, id: "download-2" };
    opts.handlers?.onDownload?.({ ...first, state: "begin" });
    opts.handlers?.onDownload?.({ ...second, state: "begin" });
    // Both finish before any frame; order of completion differs from order of start.
    opts.handlers?.onDownload?.({ ...second, state: "canceled" });
    opts.handlers?.onDownload?.({ ...first, state: "completed" });
    for (let seq = 1; seq <= 3; seq += 1) {
      opts.onFrame({ seq, format: "jpeg", base64: "AAAA", width: 800, height: 600, offsetTop: 0 });
    }
    expect(frames.map((frame) => frame.download)).toEqual([
      { ...first, url: "https://app.co/report", state: "completed" },
      { ...second, url: "https://app.co/report", state: "canceled" },
      undefined
    ]);
    expect(JSON.stringify(frames)).not.toContain("SECRET");
    expect(JSON.stringify(frames)).not.toContain("hidden");
    unsubscribe();
    await provider.endTakeover("t", { reason: "done" });
  });

  it("a3-agent-browser-04: preserves download identity on separate begin and terminal frames", async () => {
    const page = fakeCdpPage();
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: createInMemoryBrowserArtifactSink(), clock: () => 0 });
    await provider.ensureOpen("t", AGENT);
    await provider.startTakeover("t", { actor: "user", reason: "export" });
    const frames: TakeoverStreamFrame[] = [];
    const unsubscribe = await provider.subscribeTakeoverFrames("t", (frame) => frames.push(frame));
    const opts = page.lastStart!;
    const file = { id: "download-1", filename: "report.csv", url: "https://app.co/report" };
    opts.handlers?.onDownload?.({ ...file, state: "begin" });
    opts.onFrame({ seq: 1, format: "jpeg", base64: "AAAA", width: 800, height: 600, offsetTop: 0 });
    opts.handlers?.onDownload?.({ ...file, state: "completed" });
    opts.handlers?.onFocus?.({ type: "password", name: "password" });
    opts.onFrame({ seq: 2, format: "jpeg", base64: "SECRETPIXELS", width: 800, height: 600, offsetTop: 0 });
    expect(frames.map((frame) => frame.download)).toEqual([{ ...file, state: "begin" }, { ...file, state: "completed" }]);
    expect(frames[1]).toMatchObject({ masked: true });
    expect(frames[1]?.base64).toBeUndefined();
    unsubscribe();
    await provider.endTakeover("t", { reason: "done" });
  });

  it("folds a download signal onto the next frame (query stripped, shelf-ready)", async () => {
    const page = fakeCdpPage();
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: createInMemoryBrowserArtifactSink(), clock: () => 0 });
    await provider.ensureOpen("t", AGENT);
    await provider.startTakeover("t", { actor: "user", reason: "login" });
    const frames: TakeoverStreamFrame[] = [];
    await provider.subscribeTakeoverFrames("t", (f) => frames.push(f));
    const opts = page.lastStart!;

    opts.handlers?.onDownload?.({ state: "begin", filename: "backup-codes.txt", url: "https://app.co/dl?token=SECRET" });
    opts.onFrame({ seq: 1, format: "jpeg", base64: "AAAA", width: 800, height: 600, offsetTop: 0 });
    const withDownload = frames.at(-1)!;
    expect(withDownload.download).toMatchObject({ state: "begin", filename: "backup-codes.txt", url: "https://app.co/dl" });
    expect(JSON.stringify(withDownload.download)).not.toContain("SECRET"); // the tokened query never leaves

    // It is ONE-SHOT: the following frame carries no stale download.
    opts.onFrame({ seq: 2, format: "jpeg", base64: "BBBB", width: 800, height: 600, offsetTop: 0 });
    expect(frames.at(-1)?.download).toBeUndefined();
  });
});

describe("PlaywrightBrowserSessionProvider — dead-browser honesty (defect #4)", () => {
  /** A CDP page whose liveness can be toggled off + that exposes a disconnect feed the test can fire. */
  function dyingPage(): BrowserPageSource & { die(): void } {
    let live = true;
    const listeners = new Set<() => void>();
    return {
      hasPage: () => live,
      currentUrl: () => "https://app.co/login",
      async capturePng() {
        return live ? { bytes: new TextEncoder().encode("png"), totalBytes: 3, truncated: false } : undefined;
      },
      async pageText() {
        return "";
      },
      async pageTitle() {
        return "Sign in";
      },
      async storageState() {
        return undefined;
      },
      canScreencast: () => live, // flips false the moment the backing browser dies.
      async startScreencast() {
        /* no frames needed for this test */
      },
      async stopScreencast() {
        /* idempotent */
      },
      async dispatchInput() {
        /* zero-retention */
      },
      onDisconnect(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      die() {
        live = false;
        for (const l of [...listeners]) l();
      }
    };
  }

  it("ENDS the take-over (clears state.takeover) when the backing browser disconnects", async () => {
    const page = dyingPage();
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: createInMemoryBrowserArtifactSink(), clock: () => 0 });
    await provider.ensureOpen("t", AGENT);
    await provider.startTakeover("t", { actor: "user", reason: "login" });

    // While the browser is live the window is genuinely streamable + the agent is suspended.
    expect(provider.canStreamTakeover("t")).toBe(true);
    expect(provider.isObservationSuspended("t")).toBe(true);

    // The backing browser dies (user closed it / crash / sleep) → the provider fires its disconnect feed.
    page.die();
    await new Promise((resolve) => setTimeout(resolve, 0)); // teardown + durability now form an awaited hand-back.

    // The surface is now HONEST: not streamable, `state.takeover` cleared (agent can resume), window truly ended.
    expect(provider.canStreamTakeover("t")).toBe(false);
    expect(provider.isObservationSuspended("t")).toBe(false);
    await expect(provider.endTakeover("t")).rejects.toThrow(/no active takeover/i);

    // A take-over receipt WAS minted for the aborted window (the death is recorded, not swallowed).
    const events = await provider.events("t");
    expect(events.some((e) => e.kind === "takeover.ended")).toBe(true);
  });
});

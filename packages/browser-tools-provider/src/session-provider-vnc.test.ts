// VNC-BROWSER Phase 4 — the take-over authority's PREMIUM VNC tier + control lock, unit-tested against a fake
// container page (deterministic, no real browser): the `canVncTakeover` gate, the reporter-only human-action
// log that flows while pixels transit the human's own noVNC WS (value-free, folded into the receipt), the
// control lock that pauses the agent while the human drives, and the provider-level drive refusal.

import { describe, expect, it } from "vitest";
import { createInMemoryBrowserArtifactSink } from "@omega/core";
import {
  createOmegaPlaywrightBrowserToolsProvider,
  createPlaywrightBrowserSessionProvider,
  type BrowserPageSource
} from "./index.js";
import type { CdpTakeoverStartOptions } from "./cdp-takeover.js";

const AGENT = { protocol: "omega-agent-process-ref/v0", id: "proc-x" } as never;

/** Flush the fire-and-forget reporter start (`void startVncTakeoverReporter` awaits an async page method). */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * A fake CONTAINER page: CDP-capable AND VNC-capable, exposing the reporter-only options + the lock state so the
 * test can drive credential-safe signals and assert the control lock without a real browser.
 */
function fakeVncContainerPage(): BrowserPageSource & {
  reporterStart?: CdpTakeoverStartOptions;
  reporterStops: number;
  locked: boolean;
} {
  let url = "https://app.co/login";
  const self = {
    reporterStart: undefined as CdpTakeoverStartOptions | undefined,
    reporterStops: 0,
    locked: false,
    hasPage: () => true,
    currentUrl: () => url,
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
    // The container page IS a live Chromium (CDP-capable) that ALSO serves VNC.
    canScreencast: () => true,
    async startScreencast() {
      /* the CDP screencast tier is not exercised in the VNC path */
    },
    async stopScreencast() {
      /* no-op */
    },
    async dispatchInput() {
      /* no-op */
    },
    // ── VNC premium tier + control lock (Phase 4) ──
    canVnc: () => true,
    vncEndpoint: () => ({ host: "127.0.0.1", cdpPort: 9222, novncPort: 6080 }),
    async startReporter(options: CdpTakeoverStartOptions) {
      // The session provider hands the shared take-over options; the PAGE (the real provider) is what forces
      // reporter-only (no screencast) — so here we just capture the options to drive the safe signals.
      self.reporterStart = options;
    },
    async stopReporter() {
      self.reporterStops += 1;
    },
    lockAgentInput() {
      self.locked = true;
    },
    unlockAgentInput() {
      self.locked = false;
    },
    set(next: string) {
      url = next;
    }
  };
  return self;
}

describe("PlaywrightBrowserSessionProvider — VNC premium tier gate (Phase 4)", () => {
  it("canVncTakeover is FAIL-CLOSED: false with no window, true once a window is open on a VNC container", async () => {
    const page = fakeVncContainerPage();
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: createInMemoryBrowserArtifactSink(), clock: () => 0 });
    await provider.ensureOpen("t", AGENT);
    expect(provider.canVncTakeover("t")).toBe(false); // no window yet
    await provider.startTakeover("t", { actor: "user", reason: "login" });
    expect(provider.canVncTakeover("t")).toBe(true); // window open + container serves VNC
    expect(provider.vncEndpoint()).toEqual({ host: "127.0.0.1", cdpPort: 9222, novncPort: 6080 });
    // The SAME window is also CDP-streamable (VNC is only a transport swap for it).
    expect(provider.canStreamTakeover("t")).toBe(true);
  });

  it("canVncTakeover stays false on an in-process page (no VNC endpoint advertised)", async () => {
    // A CDP-capable page that does NOT advertise VNC (canVnc absent).
    const page: BrowserPageSource = {
      hasPage: () => true,
      currentUrl: () => "https://app.co/login",
      capturePng: async () => ({ bytes: new Uint8Array([1]), totalBytes: 1, truncated: false }),
      pageText: async () => "",
      pageTitle: async () => "",
      storageState: async () => undefined,
      canScreencast: () => true,
      startScreencast: async () => undefined,
      stopScreencast: async () => undefined,
      dispatchInput: async () => undefined
    };
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: createInMemoryBrowserArtifactSink(), clock: () => 0 });
    await provider.ensureOpen("t", AGENT);
    await provider.startTakeover("t", { actor: "user", reason: "login" });
    expect(provider.canVncTakeover("t")).toBe(false); // container not attached ⇒ premium tier fail-closed
    expect(provider.canStreamTakeover("t")).toBe(true); // the light CDP tier is still available
  });
});

describe("PlaywrightBrowserSessionProvider — VNC reporter yields a value-free human-action trail (Phase 4)", () => {
  it("auto-starts the reporter (reporter-only), logs safe signals, and folds them into the receipt with no typed values", async () => {
    const page = fakeVncContainerPage();
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: createInMemoryBrowserArtifactSink(), clock: () => 0 });
    await provider.ensureOpen("t", AGENT);
    await provider.startTakeover("t", { actor: "user", reason: "login" });
    await flush(); // the reporter starts fire-and-forget on window open

    const opts = page.reporterStart;
    expect(opts).toBeDefined(); // the SAME cdp-takeover reporter was injected, reporter-only

    // Safe page signals become human-action events — field NAMES only, never a typed value.
    opts!.handlers?.onNavigation?.("https://app.co/login?token=SUPERSECRET");
    opts!.handlers?.onClick?.('button "Sign in"');
    opts!.handlers?.onFocus?.({ type: "password", name: "password" }); // credential moment → masked marker
    opts!.handlers?.onFieldEdit?.("password"); // suppressed while masked (no value, not even the name churns the log)
    opts!.handlers?.onBlur?.();
    opts!.handlers?.onSubmit?.(["email"]); // submit carries field NAMES only
    page.set("https://app.co/feed");
    opts!.handlers?.onNavigation?.("https://app.co/feed");

    const events = await provider.events("t");
    expect(events.filter((e) => e.kind === "takeover.credential_masked").length).toBe(1);

    // Resume: the receipt folds the full safe trail; the credential segment is redacted; no typed value leaks.
    const receipt = await provider.endTakeover("t", { reason: "resumed" });
    expect(receipt.humanActions.map((a) => a.kind)).toEqual(["navigate", "click", "credential_masked", "submit", "navigate"]);
    expect(receipt.humanActions.find((a) => a.kind === "credential_masked")?.redacted).toBe(true);
    // The tokened query never entered the log (navigate is reduced to host+path).
    expect(receipt.humanActions[0]?.url).toBe("app.co/login");
    expect(JSON.stringify(receipt.humanActions)).not.toContain("SUPERSECRET");
    // Reporter torn down on hand-back.
    expect(page.reporterStops).toBe(1);
  });
});

describe("PlaywrightBrowserSessionProvider — take-over container lifecycle seam (Phase 5)", () => {
  it("provisions the session's container when the window opens and releases it when the window ends", async () => {
    const page = fakeVncContainerPage();
    const provisioned: string[] = [];
    const released: string[] = [];
    const provider = createPlaywrightBrowserSessionProvider({
      page,
      artifactSink: createInMemoryBrowserArtifactSink(),
      clock: () => 0,
      takeoverContainer: {
        provision: (sessionId) => provisioned.push(sessionId),
        release: (sessionId) => released.push(sessionId)
      }
    });
    await provider.ensureOpen("t", AGENT);
    expect(provisioned).toEqual([]); // nothing provisioned before a take-over
    await provider.startTakeover("t", { actor: "user", reason: "login" });
    expect(provisioned).toEqual(["t"]); // window open ⇒ lazy provision of this session's container
    expect(released).toEqual([]);
    await provider.endTakeover("t", { reason: "resumed" });
    expect(released).toEqual(["t"]); // window close ⇒ release into the grace/reclaim window
  });

  it("is a no-op when no container lifecycle is wired (P1-P4 flow unchanged)", async () => {
    const page = fakeVncContainerPage();
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: createInMemoryBrowserArtifactSink(), clock: () => 0 });
    await provider.ensureOpen("t", AGENT);
    // No takeoverContainer option ⇒ start/end never throw and behave exactly as before.
    await provider.startTakeover("t", { actor: "user", reason: "login" });
    const receipt = await provider.endTakeover("t", { reason: "resumed" });
    expect(receipt.sessionId).toBe("t");
  });
});

describe("PlaywrightBrowserSessionProvider — control lock pauses the agent while the human drives (Phase 4)", () => {
  it("engages the page's control lock on startTakeover and releases it on endTakeover", async () => {
    const page = fakeVncContainerPage();
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: createInMemoryBrowserArtifactSink(), clock: () => 0 });
    await provider.ensureOpen("t", AGENT);
    expect(page.locked).toBe(false);
    await provider.startTakeover("t", { actor: "user", reason: "login" });
    expect(page.locked).toBe(true); // the agent's drive is paused the moment the human takes over
    await provider.endTakeover("t", { reason: "resumed" });
    expect(page.locked).toBe(false); // control handed back to the agent
  });
});

describe("OmegaPlaywrightBrowserToolsProvider — the control lock actually refuses agent drives (Phase 4)", () => {
  it("a locked provider throws on every drive method before touching the page; unlocking clears it", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider();
    expect(provider.isAgentInputLocked()).toBe(false);
    provider.lockAgentInput();
    expect(provider.isAgentInputLocked()).toBe(true);
    // Every agent drive is refused BEFORE launching/touching the page (so no browser is even created here).
    await expect(provider.open({ url: "https://example.com" })).rejects.toThrow(/locked/i);
    await expect(provider.click({ text: "Sign in" })).rejects.toThrow(/locked/i);
    await expect(provider.type({ selector: "#u", text: "x" })).rejects.toThrow(/locked/i);
    await expect(provider.navigate({ direction: "reload" })).rejects.toThrow(/locked/i);
    provider.unlockAgentInput();
    expect(provider.isAgentInputLocked()).toBe(false);
  });

  it("advertises the VNC endpoint only when constructed with a container config (fail-closed otherwise)", () => {
    const inProcess = createOmegaPlaywrightBrowserToolsProvider();
    expect(inProcess.canVnc()).toBe(false);
    expect(inProcess.vncEndpoint()).toBeUndefined();

    const container = createOmegaPlaywrightBrowserToolsProvider({
      cdpEndpoint: "http://127.0.0.1:9222",
      vncEndpoint: { host: "127.0.0.1", novncPort: 6080 }
    });
    expect(container.canVnc()).toBe(true);
    expect(container.vncEndpoint()).toEqual({ host: "127.0.0.1", cdpPort: 9222, novncPort: 6080 });
  });
});

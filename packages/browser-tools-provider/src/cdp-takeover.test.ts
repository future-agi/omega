// V2 INTERACTIVE-TAKEOVER — the CDP channel's CONTINUOUS-CADENCE heartbeat + input fidelity, unit-tested
// against a fake CDP session (deterministic, no real browser, fake timers). Proves:
//   - the screencast starts with the crisp defaults (jpeg, q70, 1440×900, everyNthFrame 1);
//   - a STATIC page still streams: the heartbeat re-captures the current view on a steady tick so frames keep
//     flowing when `Page.screencastFrame` is silent (the "frozen first frame" fix);
//   - a real screencast frame RESETS the cadence: no redundant heartbeat capture fires right after one;
//   - the mask gate (`shouldEmitHeartbeat`) suppresses the capture entirely (no screenshot of a credential field);
//   - key dispatch supplies a virtual-key code for control keys, letters and digits, `text` for Enter and printable
//     chars, and never carries text on a keyUp.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { Download, Page } from "playwright";
import { CdpTakeoverChannel, type TakeoverDownload, type TakeoverInputEvent } from "./cdp-takeover.js";

interface SendCall {
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

/** A fake CDP session: records every `send`, answers `captureScreenshot` / `getNavigationHistory` /
 *  `getFrameTree`, and exposes the event handlers so tests can drive load-lifecycle + nav events. */
function fakeSession(options: { readonly refuse?: ReadonlySet<string> } = {}): {
  calls: SendCall[];
  screenshotCount: number;
  handlers: Map<string, (event: unknown) => void>;
  navHistory: { currentIndex: number; entries: unknown[] };
  cssViewport: { clientWidth: number; clientHeight: number };
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(event: string, cb: (event: unknown) => void): void;
  detach(): Promise<void>;
  fire(event: string, payload?: unknown): void;
} {
  const calls: SendCall[] = [];
  const handlers = new Map<string, (event: unknown) => void>();
  const self = {
    calls,
    screenshotCount: 0,
    handlers,
    // Default: one history entry at index 0 → no back, no forward. Tests override before firing a nav event.
    navHistory: { currentIndex: 0, entries: [{}] as unknown[] },
    cssViewport: { clientWidth: 800, clientHeight: 600 },
    async send(method: string, params?: Record<string, unknown>): Promise<unknown> {
      calls.push({ method, ...(params !== undefined ? { params } : {}) });
      if (options.refuse?.has(method) === true) {
        throw new Error(`Protocol error (${method}): refused by the fake session`);
      }
      if (method === "Page.captureScreenshot") {
        self.screenshotCount += 1;
        return { data: `SHOT${self.screenshotCount}` };
      }
      if (method === "Page.getNavigationHistory") {
        return { currentIndex: self.navHistory.currentIndex, entries: self.navHistory.entries };
      }
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "MAIN" } } };
      }
      if (method === "Page.getLayoutMetrics") {
        return {
          cssLayoutViewport: { ...self.cssViewport, pageX: 0, pageY: 900 },
          // Device pixels and full-document dimensions are NOT the pointer coordinate space.
          layoutViewport: { clientWidth: 1600, clientHeight: 1200 },
          cssContentSize: { width: 800, height: 3000 }
        };
      }
      return {};
    },
    on(event: string, cb: (event: unknown) => void): void {
      handlers.set(event, cb);
    },
    async detach(): Promise<void> {
      /* no-op */
    },
    /** Fire one registered CDP event handler (loading lifecycle, navigation, …). */
    fire(event: string, payload?: unknown): void {
      handlers.get(event)?.(payload);
    }
  };
  return self;
}

/** Flush pending microtasks/timers so a fire-and-forget CDP query (getNavigationHistory/getFrameTree) settles. */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function fakePage(session: ReturnType<typeof fakeSession>, viewport: { width: number; height: number } | null = { width: 1280, height: 800 }): Page {
  return {
    context() {
      return { newCDPSession: async () => session };
    },
    viewportSize() {
      return viewport;
    }
  } as unknown as Page;
}

/** Fire a real change-driven screencast frame through the channel's registered handler. */
function fireScreencastFrame(session: ReturnType<typeof fakeSession>, data: string): void {
  session.handlers.get("Page.screencastFrame")?.({ data, sessionId: 1, metadata: { deviceWidth: 1280, deviceHeight: 800, offsetTop: 0 } });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("CdpTakeoverChannel — continuous-cadence heartbeat", () => {
  it("starts the screencast with crisp defaults and streams a static page via the heartbeat", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const session = fakeSession();
    const channel = new CdpTakeoverChannel(fakePage(session));
    const frames: Array<{ base64: string }> = [];

    await channel.start({ onFrame: (f) => frames.push({ base64: f.base64 }), heartbeatIntervalMs: 100 });

    // The screencast was configured with the crisp defaults.
    const start = session.calls.find((c) => c.method === "Page.startScreencast");
    expect(start?.params).toMatchObject({ format: "jpeg", quality: 70, maxWidth: 1440, maxHeight: 900, everyNthFrame: 1 });

    // A STATIC page (no screencastFrame events) still streams: three ticks → three heartbeat captures.
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(100);
    expect(frames.length).toBeGreaterThanOrEqual(3);
    expect(session.screenshotCount).toBeGreaterThanOrEqual(3);
    // The heartbeat capture reused the stream quality.
    expect(session.calls.find((c) => c.method === "Page.captureScreenshot")?.params).toMatchObject({ format: "jpeg", quality: 70 });

    await channel.stop();
  });

  it("a real screencast frame resets the cadence (no redundant heartbeat right after)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const session = fakeSession();
    const channel = new CdpTakeoverChannel(fakePage(session));
    const frames: string[] = [];
    await channel.start({ onFrame: (f) => frames.push(f.base64), heartbeatIntervalMs: 100 });

    await vi.advanceTimersByTimeAsync(100); // t=100 → heartbeat #1
    expect(session.screenshotCount).toBe(1);

    await vi.advanceTimersByTimeAsync(50); // t=150, no tick yet
    fireScreencastFrame(session, "REALFRAME"); // a real change at t=150 resets lastEmitAt
    expect(frames).toContain("REALFRAME");

    await vi.advanceTimersByTimeAsync(50); // t=200 tick, but only 50ms since the real frame → suppressed
    expect(session.screenshotCount).toBe(1); // no new capture

    await vi.advanceTimersByTimeAsync(100); // t=300, now 150ms since the real frame → heartbeat resumes
    expect(session.screenshotCount).toBe(2);

    await channel.stop();
  });

  it("the mask gate suppresses the heartbeat capture entirely (no screenshot of a credential field)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const session = fakeSession();
    const channel = new CdpTakeoverChannel(fakePage(session));
    let masked = true;
    await channel.start({ onFrame: () => undefined, heartbeatIntervalMs: 100, shouldEmitHeartbeat: () => !masked });

    await vi.advanceTimersByTimeAsync(300);
    expect(session.screenshotCount).toBe(0); // masked → never captured

    masked = false;
    await vi.advanceTimersByTimeAsync(100);
    expect(session.screenshotCount).toBeGreaterThanOrEqual(1); // unmasked → resumes

    await channel.stop();
  });

  it("stops the heartbeat on stop() — no captures after teardown", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const session = fakeSession();
    const channel = new CdpTakeoverChannel(fakePage(session));
    await channel.start({ onFrame: () => undefined, heartbeatIntervalMs: 100 });
    await vi.advanceTimersByTimeAsync(100);
    const afterFirst = session.screenshotCount;
    await channel.stop();
    await vi.advanceTimersByTimeAsync(500);
    expect(session.screenshotCount).toBe(afterFirst); // no further captures once stopped
  });
});

describe("CdpTakeoverChannel — retarget (MULTI-TAB tab switch)", () => {
  it("stops the old target's screencast and starts the new target's, then frames+input follow it", async () => {
    const session1 = fakeSession();
    const session2 = fakeSession();
    const page1 = fakePage(session1);
    const page2 = fakePage(session2);
    const channel = new CdpTakeoverChannel(page1);
    const frames: string[] = [];
    await channel.start({ onFrame: (f) => frames.push(f.base64), heartbeatIntervalMs: 0 });

    // The first target is streaming; a frame from it flows out.
    fireScreencastFrame(session1, "TAB1FRAME");
    expect(frames).toContain("TAB1FRAME");
    expect(session1.calls.some((c) => c.method === "Page.startScreencast")).toBe(true);
    expect(channel.page).toBe(page1);

    // Switch to tab 2: the old screencast stops + detaches, the new one starts.
    await channel.retarget(page2);
    expect(session1.calls.some((c) => c.method === "Page.stopScreencast")).toBe(true);
    expect(session2.calls.some((c) => c.method === "Page.startScreencast")).toBe(true);
    expect(channel.page).toBe(page2);

    // A late frame from the OLD session is dropped (we've retargeted away); a NEW-session frame flows.
    fireScreencastFrame(session1, "STALE_OLD");
    fireScreencastFrame(session2, "TAB2FRAME");
    expect(frames).not.toContain("STALE_OLD");
    expect(frames).toContain("TAB2FRAME");

    // Input now dispatches on the new target's session (scaled to its viewport).
    await channel.dispatch({ type: "mouse", action: "down", nx: 0.5, ny: 0.5, button: "left", clickCount: 1 });
    expect(session2.calls.some((c) => c.method === "Input.dispatchMouseEvent")).toBe(true);

    await channel.stop();
    expect(session2.calls.some((c) => c.method === "Page.stopScreencast")).toBe(true);
  });

  it("retarget is a no-op after stop()", async () => {
    const session1 = fakeSession();
    const session2 = fakeSession();
    const channel = new CdpTakeoverChannel(fakePage(session1));
    await channel.start({ onFrame: () => undefined, heartbeatIntervalMs: 0 });
    await channel.stop();
    await channel.retarget(fakePage(session2));
    expect(session2.calls.some((c) => c.method === "Page.startScreencast")).toBe(false);
  });
});

describe("CdpTakeoverChannel — input dispatch fidelity", () => {
  it("supplies a virtual-key code for control keys, letters and digits, and text for Enter and printable chars; keyUp carries no text", async () => {
    const session = fakeSession();
    const channel = new CdpTakeoverChannel(fakePage(session));
    await channel.start({ onFrame: () => undefined, heartbeatIntervalMs: 0 });

    await channel.dispatch({ type: "key", keyAction: "down", key: "Enter", code: "Enter" });
    await channel.dispatch({ type: "key", keyAction: "down", key: "a", code: "KeyA", text: "a" });
    await channel.dispatch({ type: "key", keyAction: "up", key: "a", code: "KeyA", text: "a" });

    const keyCalls = session.calls.filter((c) => c.method === "Input.dispatchKeyEvent").map((c) => c.params!);
    // Enter: the browser makes a key press of it, and so sends the form, only with its text.
    expect(keyCalls[0]).toMatchObject({ type: "keyDown", key: "Enter", text: "\r", unmodifiedText: "\r", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    // Printable keyDown: text + unmodifiedText insert the character.
    expect(keyCalls[1]).toMatchObject({ type: "keyDown", key: "a", text: "a", unmodifiedText: "a", windowsVirtualKeyCode: 65 });
    // keyUp never carries text.
    expect(keyCalls[2]).toMatchObject({ type: "keyUp", key: "a" });
    expect(keyCalls[2]!["text"]).toBeUndefined();

    await channel.stop();
  });

  /** What one key press sends to the browser. */
  async function pressed(events: ReadonlyArray<Omit<TakeoverInputEvent, "type">>, userAgent?: string): Promise<{ keys: Array<Record<string, unknown>>; asked: number }> {
    const session = fakeSession();
    const send = session.send.bind(session);
    let asked = 0;
    vi.spyOn(session, "send").mockImplementation(async (method, params) => {
      if (method !== "Browser.getVersion") return send(method, params);
      asked += 1;
      if (userAgent === undefined) throw new Error("not allowed here");
      return { userAgent };
    });
    const channel = new CdpTakeoverChannel(fakePage(session));
    await channel.start({ onFrame: () => undefined, heartbeatIntervalMs: 0 });
    for (const event of events) await channel.dispatch({ type: "key", ...event });
    await channel.stop();
    return { keys: session.calls.filter((c) => c.method === "Input.dispatchKeyEvent").map((c) => c.params!), asked };
  }
  const LINUX = "Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/143.0.0.0";
  const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) HeadlessChrome/143.0.0.0";

  it("gives Enter its text once, whoever sends it, and none with Ctrl, Alt or Meta", async () => {
    const enter = { key: "Enter", code: "Enter" } as const;
    const texts = async (events: Parameters<typeof pressed>[0]) => (await pressed(events)).keys.map((key) => [key["type"], key["text"]]);
    expect(await texts([{ ...enter, keyAction: "down", text: "\r" }, { ...enter, keyAction: "up" }])).toEqual([["keyDown", "\r"], ["keyUp", undefined]]);
    // A caller that worked around the missing text with a `char` of its own.
    expect(await texts([{ ...enter, keyAction: "down" }, { ...enter, keyAction: "char", text: "\r" }, { ...enter, keyAction: "up" }])).toEqual([["keyDown", "\r"], ["keyUp", undefined]]);
    // A line end that is pasted after an Enter is not that Enter.
    expect(await texts([{ ...enter, keyAction: "down" }, { ...enter, keyAction: "up" }, { keyAction: "char", text: "\n" }])).toEqual([["keyDown", "\r"], ["keyUp", undefined], ["char", "\n"]]);
    expect(await texts([{ ...enter, keyAction: "down" }, { key: "a", keyAction: "down" }, { keyAction: "char", text: "\n" }])).toEqual([["keyDown", "\r"], ["keyDown", undefined], ["char", "\n"]]);
    expect(await texts([{ ...enter, keyAction: "down", modifiers: 8 }])).toEqual([["keyDown", "\r"]]);
    for (const modifiers of [1, 2, 4]) expect(await texts([{ ...enter, keyAction: "down", modifiers }])).toEqual([["keyDown", undefined]]);
  });

  it.each([
    ["a letter", "a", "KeyA", 65],
    ["a capital letter", "Z", "KeyZ", 90],
    ["a digit", "7", "Digit7", 55],
    ["a letter elsewhere on a French keyboard, by what it types", "a", "KeyQ", 65],
    ["a letter that is not Latin, by its place", "ф", "KeyA", 65],
    ["a sign on a letter's place", ",", "KeyM", undefined],
    ["a sign on a digit's place", "!", "Digit1", undefined]
  ])("gives %s its virtual-key code", async (_name, key, code, expected) => {
    const { keys } = await pressed([{ keyAction: "down", key, code, modifiers: 2 }, { keyAction: "up", key, code, modifiers: 2 }]);
    expect(keys.map((sent) => sent["windowsVirtualKeyCode"])).toEqual([expected, expected]);
    // On a Mac the native number of a letter or digit names another key.
    expect(keys.map((sent) => sent["nativeVirtualKeyCode"])).toEqual([undefined, undefined]);
    expect(keys.map((sent) => sent["modifiers"])).toEqual([2, 2]);
  });

  it("sends Cmd with A, C, V, X and Z as Ctrl to a browser on Linux, and leaves every other Cmd alone", async () => {
    const down = (key: string, modifiers: number) => ({ keyAction: "down", key, code: `Key${key.toUpperCase()}`, modifiers }) as const;
    const { keys, asked } = await pressed([..."acvxz"].map((key) => down(key, 4)), LINUX);
    expect(keys.map((key) => key["modifiers"])).toEqual([2, 2, 2, 2, 2]);
    expect(asked).toBe(1);
    // Shift stays with it (redo). Cmd with another letter, and Ctrl with Cmd, are sent as they came.
    expect((await pressed([down("z", 12), down("k", 4), down("a", 6)], LINUX)).keys.map((key) => key["modifiers"])).toEqual([10, 4, 6]);
    // A browser that does not say where it runs is not on a Mac.
    expect((await pressed([down("a", 4)])).keys[0]).toMatchObject({ modifiers: 2 });
    expect((await pressed([down("a", 2)], LINUX)).asked).toBe(0);
  });

  it("leaves Cmd as it is for a browser on a Mac", async () => {
    const { keys } = await pressed([{ keyAction: "down", key: "c", code: "KeyC", modifiers: 4 }, { keyAction: "up", key: "c", code: "KeyC", modifiers: 4 }], MAC);
    expect(keys.map((key) => key["modifiers"])).toEqual([4, 4]);
  });

  it("scales normalized mouse + wheel coordinates to the live viewport", async () => {
    const session = fakeSession();
    const channel = new CdpTakeoverChannel(fakePage(session));
    await channel.start({ onFrame: () => undefined, heartbeatIntervalMs: 0 });

    await channel.dispatch({ type: "mouse", action: "down", nx: 0.5, ny: 0.25, button: "left", clickCount: 1 });
    await channel.dispatch({ type: "wheel", nx: 0.5, ny: 0.5, deltaX: 0, deltaY: 240 });

    const mouse = session.calls.filter((c) => c.method === "Input.dispatchMouseEvent").map((c) => c.params!);
    // 0.5 × 1280 = 640, 0.25 × 800 = 200.
    expect(mouse[0]).toMatchObject({ type: "mousePressed", x: 640, y: 200, button: "left", clickCount: 1 });
    expect(mouse[1]).toMatchObject({ type: "mouseWheel", x: 640, y: 400, deltaY: 240 });

    await channel.stop();
  });

  it("Space carries virtual-key 32 so a keydown runs the default page-scroll", async () => {
    const session = fakeSession();
    const channel = new CdpTakeoverChannel(fakePage(session));
    await channel.start({ onFrame: () => undefined, heartbeatIntervalMs: 0 });

    await channel.dispatch({ type: "key", keyAction: "down", key: " ", code: "Space", text: " " });

    const keyCall = session.calls.filter((c) => c.method === "Input.dispatchKeyEvent").map((c) => c.params!).at(-1)!;
    // VK 32 fires Blink's default scroll; `text` still inserts a space when an editable element is focused.
    expect(keyCall).toMatchObject({ type: "keyDown", key: " ", windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32, text: " " });

    await channel.stop();
  });

  it("carries modifiers on mouse + wheel dispatch (Ctrl+wheel zoom, Shift+click extend)", async () => {
    const session = fakeSession();
    const channel = new CdpTakeoverChannel(fakePage(session));
    await channel.start({ onFrame: () => undefined, heartbeatIntervalMs: 0 });

    await channel.dispatch({ type: "wheel", nx: 0.5, ny: 0.5, deltaY: 100, modifiers: 2 /* ctrl */ });
    await channel.dispatch({ type: "mouse", action: "down", nx: 0.5, ny: 0.5, button: "left", clickCount: 1, modifiers: 8 /* shift */ });

    const mouse = session.calls.filter((c) => c.method === "Input.dispatchMouseEvent").map((c) => c.params!);
    expect(mouse[0]).toMatchObject({ type: "mouseWheel", modifiers: 2 });
    expect(mouse[1]).toMatchObject({ type: "mousePressed", modifiers: 8 });

    await channel.stop();
  });
});

describe("a3-takeover-ux-01 — attached CSS viewport", () => {
  it("scales mouse and wheel input using CDP CSS metrics when Playwright has no viewport", async () => {
    const session = fakeSession();
    const channel = new CdpTakeoverChannel(fakePage(session, null));
    await channel.start({ onFrame: () => undefined, heartbeatIntervalMs: 0 });
    try {
      await channel.dispatch({ type: "mouse", action: "down", nx: 0.5, ny: 0.5 });
      await channel.dispatch({ type: "mouse", action: "up", nx: 0.5, ny: 0.5 });
      await channel.dispatch({ type: "mouse", action: "move", nx: 0.9, ny: 0.9 });
      await channel.dispatch({ type: "wheel", nx: 0.75, ny: 0.25, deltaY: 120 });
      const mouse = session.calls.filter((c) => c.method === "Input.dispatchMouseEvent").map((c) => c.params);
      expect(mouse).toMatchObject([
        { type: "mousePressed", x: 400, y: 300 },
        { type: "mouseReleased", x: 400, y: 300 },
        { type: "mouseMoved", x: 720, y: 540 },
        { type: "mouseWheel", x: 600, y: 150, deltaY: 120 }
      ]);
    } finally {
      await channel.stop();
    }
  });

  it("refreshes native dimensions after a resize and uses the new target's metrics after a tab switch", async () => {
    const first = fakeSession();
    const second = fakeSession();
    second.cssViewport = { clientWidth: 600, clientHeight: 400 };
    const channel = new CdpTakeoverChannel(fakePage(first, null));
    await channel.start({ onFrame: () => undefined, heartbeatIntervalMs: 0 });
    try {
      await channel.dispatch({ type: "mouse", action: "move", nx: 0.5, ny: 0.5 });
      first.cssViewport = { clientWidth: 1000, clientHeight: 700 };
      await channel.dispatch({ type: "mouse", action: "move", nx: 0.5, ny: 0.5 });
      expect(first.calls.filter((c) => c.method === "Input.dispatchMouseEvent").map((c) => c.params)).toMatchObject([
        { x: 400, y: 300 }, { x: 500, y: 350 }
      ]);
      await channel.retarget(fakePage(second, null));
      await channel.dispatch({ type: "mouse", action: "move", nx: 0.5, ny: 0.5 });
      expect(second.calls.find((c) => c.method === "Input.dispatchMouseEvent")?.params).toMatchObject({ x: 300, y: 200 });
    } finally {
      await channel.stop();
    }
  });

  it("uses the same current CSS dimensions for heartbeat frame metadata", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const session = fakeSession();
    const channel = new CdpTakeoverChannel(fakePage(session, null));
    const frames: Array<{ width: number; height: number }> = [];
    await channel.start({ onFrame: (frame) => frames.push(frame), heartbeatIntervalMs: 100 });
    try {
      await vi.advanceTimersByTimeAsync(100);
      expect(frames).toMatchObject([{ width: 800, height: 600 }]);
      session.cssViewport = { clientWidth: 1000, clientHeight: 700 };
      await vi.advanceTimersByTimeAsync(100);
      expect(frames).toMatchObject([{ width: 800, height: 600 }, { width: 1000, height: 700 }]);
    } finally {
      await channel.stop();
    }
  });

  it("does not invent pointer or heartbeat geometry when metrics fail; keyboard input still works", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const session = fakeSession({ refuse: new Set(["Page.getLayoutMetrics"]) });
    const channel = new CdpTakeoverChannel(fakePage(session, null));
    const onFrame = vi.fn();
    await channel.start({ onFrame, heartbeatIntervalMs: 100 });
    try {
      await channel.dispatch({ type: "mouse", action: "down", nx: 0.5, ny: 0.5 });
      await channel.dispatch({ type: "wheel", nx: 0.5, ny: 0.5, deltaY: 120 });
      await channel.dispatch({ type: "key", keyAction: "down", key: "Tab" });
      await vi.advanceTimersByTimeAsync(100);
      expect(session.calls.filter((c) => c.method === "Input.dispatchMouseEvent")).toEqual([]);
      expect(session.calls.find((c) => c.method === "Input.dispatchKeyEvent")?.params).toMatchObject({ key: "Tab" });
      expect(onFrame).not.toHaveBeenCalled();
    } finally {
      await channel.stop();
    }
  });

  it("drops input whose layout query finishes after a tab switch", async () => {
    const first = fakeSession();
    const second = fakeSession();
    let resolveMetrics!: (value: unknown) => void;
    const pendingMetrics = new Promise<unknown>((resolve) => { resolveMetrics = resolve; });
    const send = first.send.bind(first);
    vi.spyOn(first, "send").mockImplementation((method, params) => method === "Page.getLayoutMetrics" ? pendingMetrics : send(method, params));
    const channel = new CdpTakeoverChannel(fakePage(first, null));
    await channel.start({ onFrame: () => undefined, heartbeatIntervalMs: 0 });
    try {
      const input = channel.dispatch({ type: "mouse", action: "down", nx: 0.5, ny: 0.5 });
      await channel.retarget(fakePage(second, null));
      resolveMetrics({ cssLayoutViewport: first.cssViewport });
      await input;
      expect(first.calls.filter((c) => c.method === "Input.dispatchMouseEvent")).toEqual([]);
      expect(second.calls.filter((c) => c.method === "Input.dispatchMouseEvent")).toEqual([]);
    } finally {
      resolveMetrics({ cssLayoutViewport: first.cssViewport });
      await channel.stop();
    }
  });
});

describe("CdpTakeoverChannel — drag text-selection (pressed-button bitmask)", () => {
  it("carries the CDP `buttons` bitmask on every mouseMoved while a button is held (a drag, not a hover)", async () => {
    const session = fakeSession();
    const channel = new CdpTakeoverChannel(fakePage(session));
    await channel.start({ onFrame: () => undefined, heartbeatIntervalMs: 0 });

    // down → move → move → up: the two moves MUST report buttons:1 (left held), else Chromium reads them as hovers.
    await channel.dispatch({ type: "mouse", action: "down", nx: 0.2, ny: 0.5, button: "left", clickCount: 1 });
    await channel.dispatch({ type: "mouse", action: "move", nx: 0.4, ny: 0.5 });
    await channel.dispatch({ type: "mouse", action: "move", nx: 0.6, ny: 0.5 });
    await channel.dispatch({ type: "mouse", action: "up", nx: 0.6, ny: 0.5, button: "left", clickCount: 1 });
    // a move AFTER release reports no held button (buttons:0) — back to a plain hover.
    await channel.dispatch({ type: "mouse", action: "move", nx: 0.7, ny: 0.5 });

    const mouse = session.calls.filter((c) => c.method === "Input.dispatchMouseEvent").map((c) => c.params!);
    expect(mouse[0]).toMatchObject({ type: "mousePressed", buttons: 1 });
    expect(mouse[1]).toMatchObject({ type: "mouseMoved", button: "none", buttons: 1 }); // drag move
    expect(mouse[2]).toMatchObject({ type: "mouseMoved", button: "none", buttons: 1 }); // drag move
    expect(mouse[3]).toMatchObject({ type: "mouseReleased", buttons: 0 });
    expect(mouse[4]).toMatchObject({ type: "mouseMoved", buttons: 0 }); // hover again

    await channel.stop();
  });

  it("safety net: a new 'down' with a still-pressed button synthesizes a release first (never wedges the page)", async () => {
    const session = fakeSession();
    const channel = new CdpTakeoverChannel(fakePage(session));
    await channel.start({ onFrame: () => undefined, heartbeatIntervalMs: 0 });

    // A down with no matching up (pointer left the frame), then another down: the second must first release the stuck one.
    await channel.dispatch({ type: "mouse", action: "down", nx: 0.5, ny: 0.5, button: "left", clickCount: 1 });
    await channel.dispatch({ type: "mouse", action: "down", nx: 0.5, ny: 0.5, button: "left", clickCount: 1 });

    const mouse = session.calls.filter((c) => c.method === "Input.dispatchMouseEvent").map((c) => c.params!);
    expect(mouse[0]).toMatchObject({ type: "mousePressed", buttons: 1 });
    expect(mouse[1]).toMatchObject({ type: "mouseReleased", buttons: 0 }); // synthesized to un-stick
    expect(mouse[2]).toMatchObject({ type: "mousePressed", buttons: 1 }); // the real second press

    await channel.stop();
  });
});

describe("CdpTakeoverChannel — loading, history, and stop (active-tab chrome state)", () => {
  it("stamps loading on frames (start→true, load→false) and fires onLoadingChange", async () => {
    const session = fakeSession();
    const channel = new CdpTakeoverChannel(fakePage(session));
    const frames: Array<{ loading?: boolean }> = [];
    const loadingChanges: boolean[] = [];
    await channel.start({
      onFrame: (f) => frames.push({ loading: f.loading }),
      heartbeatIntervalMs: 0,
      handlers: { onLoadingChange: (l) => loadingChanges.push(l) }
    });
    await flush(); // let getFrameTree settle so main-frame filtering is active.

    // Main-frame nav start → loading true; a frame now stamps it.
    session.fire("Page.frameStartedLoading", { frameId: "MAIN" });
    fireScreencastFrame(session, "F1");
    expect(frames.at(-1)?.loading).toBe(true);
    expect(loadingChanges.at(-1)).toBe(true);

    // A SUB-FRAME start must NOT flip the top-level loading.
    session.fire("Page.frameStoppedLoading", { frameId: "SUBFRAME" });
    fireScreencastFrame(session, "F2");
    expect(frames.at(-1)?.loading).toBe(true);

    // Page load fired → loading false.
    session.fire("Page.loadEventFired", {});
    fireScreencastFrame(session, "F3");
    expect(frames.at(-1)?.loading).toBe(false);
    expect(loadingChanges).toEqual([true, false]);

    await channel.stop();
  });

  it("stamps canGoBack/canGoForward from Page.getNavigationHistory, refreshed on a main-frame navigation", async () => {
    const session = fakeSession();
    const channel = new CdpTakeoverChannel(fakePage(session));
    const frames: Array<{ canGoBack?: boolean; canGoForward?: boolean }> = [];
    await channel.start({ onFrame: (f) => frames.push({ canGoBack: f.canGoBack, canGoForward: f.canGoForward }), heartbeatIntervalMs: 0 });
    await flush(); // seed query settles: index 0 of 1 entry → no back, no forward.

    fireScreencastFrame(session, "H0");
    expect(frames.at(-1)).toMatchObject({ canGoBack: false, canGoForward: false });

    // Navigate deeper: now at index 1 of 2 → back available, forward not.
    session.navHistory = { currentIndex: 1, entries: [{}, {}] };
    session.fire("Page.frameNavigated", { frame: { id: "MAIN", url: "https://x.co/2" } });
    await flush();
    fireScreencastFrame(session, "H1");
    expect(frames.at(-1)).toMatchObject({ canGoBack: true, canGoForward: false });

    // Go back: index 0 of 2 → forward available, back not.
    session.navHistory = { currentIndex: 0, entries: [{}, {}] };
    session.fire("Page.frameNavigated", { frame: { id: "MAIN", url: "https://x.co/1" } });
    await flush();
    fireScreencastFrame(session, "H2");
    expect(frames.at(-1)).toMatchObject({ canGoBack: false, canGoForward: true });

    await channel.stop();
  });

  it("stopLoading() calls Page.stopLoading and flips loading false (Stop→Reload is instant)", async () => {
    const session = fakeSession();
    const channel = new CdpTakeoverChannel(fakePage(session));
    const loadingChanges: boolean[] = [];
    await channel.start({ onFrame: () => undefined, heartbeatIntervalMs: 0, handlers: { onLoadingChange: (l) => loadingChanges.push(l) } });
    await flush();

    session.fire("Page.frameStartedLoading", { frameId: "MAIN" });
    expect(loadingChanges.at(-1)).toBe(true);

    await channel.stopLoading();
    expect(session.calls.some((c) => c.method === "Page.stopLoading")).toBe(true);
    expect(loadingChanges.at(-1)).toBe(false); // no `load` event will fire for a stopped nav — flipped optimistically.

    await channel.stop();
  });
});

describe("CdpTakeoverChannel — download events (handlers.onDownload)", () => {
  /** A fake page that also records Playwright `download` listeners. */
  function downloadPage(session: ReturnType<typeof fakeSession>): { page: Page; listeners: Map<string, (download: Download) => void> } {
    const listeners = new Map<string, (download: Download) => void>();
    const page = {
      ...(fakePage(session) as unknown as Record<string, unknown>),
      on(event: string, cb: (download: Download) => void) {
        listeners.set(event, cb);
      },
      off(event: string, cb: (download: Download) => void) {
        if (listeners.get(event) === cb) listeners.delete(event);
      }
    } as unknown as Page;
    return { page, listeners };
  }

  it("never sends Browser.setDownloadBehavior: that request replaces where the browser saves files and cannot be undone", async () => {
    const session = fakeSession();
    const { page } = downloadPage(session);
    const channel = new CdpTakeoverChannel(page);
    await channel.start({ onFrame: () => {}, heartbeatIntervalMs: 0, handlers: { onDownload: () => {} } });
    expect(session.calls.map((c) => c.method)).not.toContain("Browser.setDownloadBehavior");
    await channel.stop();
    expect(session.calls.map((c) => c.method)).not.toContain("Browser.setDownloadBehavior");
  });

  it("reports Playwright's download event as begin then completed or canceled, and drops the listener with the session", async () => {
    const session = fakeSession();
    const { page, listeners } = downloadPage(session);
    const channel = new CdpTakeoverChannel(page);
    const heard: TakeoverDownload[] = [];
    await channel.start({ onFrame: () => {}, heartbeatIntervalMs: 0, handlers: { onDownload: (info) => heard.push(info) } });
    expect(channel.downloadEventSource).toBe("playwright");

    const download = (failure: string | null | Error) => ({
      suggestedFilename: () => "orders.csv",
      url: () => "http://127.0.0.1/orders.csv",
      failure: async () => {
        if (failure instanceof Error) throw failure;
        return failure;
      }
    }) as unknown as Download;
    listeners.get("download")?.(download(null));
    await flush();
    listeners.get("download")?.(download("canceled"));
    await flush();
    listeners.get("download")?.(download(new Error("connection closed")));
    await flush();
    // a3-agent-browser-04: every terminal event must update its named entry, including rejection.
    const metadata = { id: expect.any(String), filename: "orders.csv", url: "http://127.0.0.1/orders.csv" };
    expect(heard).toEqual([
      { ...metadata, state: "begin" },
      { ...metadata, state: "completed" },
      { ...metadata, state: "begin" },
      { ...metadata, state: "canceled" },
      { ...metadata, state: "begin" },
      { ...metadata, state: "canceled" }
    ]);
    const ids = heard.map((event) => (event as TakeoverDownload & { id: string }).id);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[3]).toBe(ids[2]);
    expect(ids[5]).toBe(ids[4]);
    expect(new Set([ids[0], ids[2], ids[4]]).size).toBe(3); // identical file names are distinct downloads

    await channel.stop();
    expect(listeners.has("download")).toBe(false);
  });
});

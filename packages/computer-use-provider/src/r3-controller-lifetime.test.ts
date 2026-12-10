import { describe, expect, it } from "vitest";
import type { ComputerAction } from "./actions.js";
import { ComputerUseController, ComputerUseRefusedError } from "./controller.js";
import { performNativeCall } from "./native.js";
import type { ComputerUsePolicy } from "./policy.js";
import { RecordingDesktop, TEST_PNG } from "./test-desktop.test-support.js";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const settled = <T>(promise: Promise<T>) => promise.then((value) => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }));

describe("r3 controller: take-over during Stop (lens #3570 P2-1)", () => {
  it("rejects a take-over while Stop is pending and leaves the next session usable", async () => {
    const desktop = new RecordingDesktop();
    const removal = deferred();
    const entered = deferred();
    const stopDesktop = desktop.stop.bind(desktop);
    desktop.stop = async () => { entered.resolve(); await removal.promise; await stopDesktop(); };
    const controller = new ComputerUseController({ desktop, settleMs: 0, viewerOnTakeover: false });
    await controller.start();
    const stopping = controller.stop();
    await entered.promise;
    const takeover = await settled(controller.startTakeover());
    removal.resolve();
    await stopping;
    expect(takeover.error).toBeInstanceOf(Error);
    expect(controller.takeoverActive).toBe(false);
    await controller.perform({ type: "click", x: 1, y: 1, button: "left", clicks: 1 });
    expect(desktop.performed).toHaveLength(1);
  });

  // lens-4435 P2-1: a failed set-up fails closed. The person asked for control, so the agent stays
  // locked out (with no viewer) until an explicit endTakeover; the old rollback handed control back.
  it("keeps the take-over when desktop startup fails, until endTakeover", async () => {
    const desktop = new RecordingDesktop();
    desktop.start = async () => { throw new Error("no sandbox"); };
    const controller = new ComputerUseController({ desktop, settleMs: 0, viewerOnTakeover: false });
    await expect(controller.startTakeover()).rejects.toThrow("no sandbox");
    expect(controller.takeoverActive).toBe(true);
    await controller.endTakeover();
    expect(controller.takeoverActive).toBe(false);
  });

  it("keeps the take-over, with no viewer, when the viewer cannot open, until endTakeover", async () => {
    const desktop = new RecordingDesktop();
    desktop.openViewer = async () => { throw new Error("no vnc"); };
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    await expect(controller.startTakeover()).rejects.toThrow("no vnc");
    expect(controller.takeoverActive).toBe(true);
    expect(controller.record.events().map((e) => e.kind)).toEqual(["session.started", "takeover.started"]);
    await controller.endTakeover();
    expect(controller.takeoverActive).toBe(false);
    expect(controller.record.events().map((e) => e.kind)).toEqual(["session.started", "takeover.started", "takeover.ended"]);
  });
});

describe("r3 controller: cancellation fences observations and prompting (lens #3570 P2-2)", () => {
  it("does not start, capture or record a pre-aborted screenshot", async () => {
    const desktop = new RecordingDesktop();
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    await expect(controller.perform({ type: "screenshot" }, { signal: AbortSignal.abort() })).rejects.toThrow();
    expect(desktop.isRunning()).toBe(false);
    expect(desktop.screenshots).toBe(0);
    expect(controller.record.events()).toEqual([]);
  });

  it("does not ask the approver for a pre-aborted action", async () => {
    let asked = 0;
    const controller = new ComputerUseController({ desktop: new RecordingDesktop(), settleMs: 0, policy: { approve: () => { asked += 1; return true; } } });
    await expect(controller.perform({ type: "key", keys: "super+e" }, { signal: AbortSignal.abort() })).rejects.toThrow();
    expect(asked).toBe(0);
  });

  it("drops a screenshot cancelled during capture", async () => {
    const desktop = new RecordingDesktop();
    const shot = deferred<Uint8Array>();
    const entered = deferred();
    desktop.screenshot = async () => { entered.resolve(); return shot.promise; };
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const abort = new AbortController();
    const pending = settled(controller.perform({ type: "screenshot" }, { signal: abort.signal }));
    await entered.promise;
    abort.abort();
    shot.resolve(TEST_PNG);
    const result = await pending;
    expect(result.error).toBeDefined();
    expect(controller.record.events().some((e) => e.kind === "screenshot")).toBe(false);
  });

  it("does not record or return a pointer position read after cancellation", async () => {
    const desktop = new RecordingDesktop() as RecordingDesktop & { cursorPosition?: () => Promise<{ x: number; y: number }> };
    const point = deferred<{ x: number; y: number }>();
    const entered = deferred();
    desktop.cursorPosition = async () => { entered.resolve(); return point.promise; };
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const abort = new AbortController();
    const pending = settled(controller.perform({ type: "cursor_position" }, { signal: abort.signal }));
    await entered.promise;
    abort.abort();
    point.resolve({ x: 3, y: 4 });
    const result = await pending;
    expect(result.error).toBeDefined();
    expect(controller.record.events().some((e) => e.kind === "action")).toBe(false);
  });

  it("passes the signal to the native fallback capture and returns no image after cancellation", async () => {
    const desktop = new RecordingDesktop();
    const shot = deferred<Uint8Array>();
    const entered = deferred();
    desktop.screenshot = async () => { entered.resolve(); return shot.promise; };
    const controller = new ComputerUseController({ desktop, settleMs: 0, screenshotAfterAction: false });
    const abort = new AbortController();
    const pending = settled(performNativeCall(controller, "computer", () => [{ type: "click", x: 1, y: 1, button: "left", clicks: 1 }], { signal: abort.signal }));
    await entered.promise;
    abort.abort();
    shot.resolve(TEST_PNG);
    const result = await pending;
    expect(result.value?.pngBase64).toBeUndefined();
    expect(result.error).toBeDefined();
    expect(controller.record.events().some((e) => e.kind === "screenshot")).toBe(false);
  });

  it("starts no recovery capture after an action refused for a cancelled call", async () => {
    const desktop = new RecordingDesktop();
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy: { deniedActions: ["click"] } });
    const abort = new AbortController();
    abort.abort();
    await expect(performNativeCall(controller, "computer", () => [{ type: "click", x: 1, y: 1, button: "left", clicks: 1 }], { signal: abort.signal })).rejects.toThrow();
    expect(desktop.screenshots).toBe(0);
  });

  // lens-4442 P2-1: the abort lands while the approver decides, after the entry-time check passed, so
  // only the fence after approval and the signal-aware recovery capture keep the screenshot out.
  it("starts no recovery capture when the call is cancelled while the approver decides", async () => {
    const desktop = new RecordingDesktop();
    const abort = new AbortController();
    let asked = 0;
    const policy = { risk: { click: "high" }, approve: () => { asked += 1; abort.abort(); return false; } } as ComputerUsePolicy;
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy });
    const result = await settled(performNativeCall(controller, "computer", () => [{ type: "click", x: 1, y: 1, button: "left", clicks: 1 }], { signal: abort.signal }));
    expect(asked).toBe(1);
    expect((result.error as Error | undefined)?.name).toBe("AbortError");
    expect(result.value).toBeUndefined();
    expect(desktop.performed).toEqual([]);
    expect(desktop.screenshots).toBe(0);
    expect(controller.record.events().some((e) => e.kind === "screenshot")).toBe(false);
    expect(desktop.isRunning()).toBe(true);
  });
});

describe("r3 controller: dispatch-time policy (lens #3570 P2-3)", () => {
  it("refuses a queued action whose decision became ask while it waited", async () => {
    const desktop = new RecordingDesktop();
    const first = deferred();
    const entered = deferred();
    const perform = desktop.perform.bind(desktop);
    let calls = 0;
    desktop.perform = async (action) => {
      calls += 1;
      if (calls === 1) { entered.resolve(); await first.promise; }
      await perform(action);
    };
    const risk: Record<string, string> = {};
    const policy = { risk } as ComputerUsePolicy;
    const controller = new ComputerUseController({ desktop, settleMs: 0, screenshotAfterAction: false, policy });
    const one = controller.perform({ type: "click", x: 1, y: 1, button: "left", clicks: 1 });
    await entered.promise;
    const two = settled(controller.perform({ type: "click", x: 2, y: 2, button: "left", clicks: 1 }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    risk.click = "critical";
    first.resolve();
    await one;
    const result = await two;
    expect(result.error).toBeInstanceOf(ComputerUseRefusedError);
    expect(desktop.performed).toHaveLength(1);
  });

  it("refuses a queued approved action whose risk rose while it waited", async () => {
    const desktop = new RecordingDesktop();
    const first = deferred();
    const entered = deferred();
    const perform = desktop.perform.bind(desktop);
    let calls = 0;
    desktop.perform = async (action) => {
      calls += 1;
      if (calls === 1) { entered.resolve(); await first.promise; }
      await perform(action);
    };
    const risk: Record<string, string> = { click: "high" };
    const policy = { risk, approve: () => true } as ComputerUsePolicy;
    const controller = new ComputerUseController({ desktop, settleMs: 0, screenshotAfterAction: false, policy });
    const one = controller.perform({ type: "click", x: 1, y: 1, button: "left", clicks: 1 });
    await entered.promise;
    const two = settled(controller.perform({ type: "click", x: 2, y: 2, button: "left", clicks: 1 }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    risk.click = "critical";
    first.resolve();
    await one;
    expect((await two).error).toBeInstanceOf(ComputerUseRefusedError);
    expect(desktop.performed).toHaveLength(1);
  });
});

describe("r3 controller: validated action identity (lens #3570 P2-4)", () => {
  it("records a validation refusal of a direct action without its raw arguments", async () => {
    const controller = new ComputerUseController({ desktop: new RecordingDesktop(), settleMs: 0 });
    const raw = { type: "hold_key", key: "a", duration: 99, secret: "do-not-store" } as unknown as ComputerAction;
    await expect(controller.perform(raw)).rejects.toThrow("duration");
    const refused = controller.record.events().filter((e) => e.kind === "action.refused");
    expect(refused).toHaveLength(1);
    expect(refused[0]).not.toHaveProperty("action");
    expect(JSON.stringify(refused[0])).not.toContain("do-not-store");
  });

  it("dispatches the action that was approved even if the approver edits what it was shown", async () => {
    const desktop = new RecordingDesktop();
    let asked = 0;
    const policy: ComputerUsePolicy = {
      approve: (request) => {
        asked += 1;
        try { (request.action as { x: number }).x = 999; } catch { /* frozen */ }
        // lens-4442 P2-2: the nested modifiers must be frozen too, not shared with what is dispatched.
        const modifiers = (request.action as { modifiers: string[] }).modifiers;
        try { modifiers[0] = "ctrl"; } catch { /* frozen */ }
        try { modifiers.push("alt"); } catch { /* frozen */ }
        return true;
      }
    };
    const controller = new ComputerUseController({ desktop, settleMs: 0, screenshotAfterAction: false, policy });
    const outcome = await controller.perform({ type: "click", x: 5, y: 6, button: "left", clicks: 1, modifiers: ["super"] });
    expect(asked).toBe(1);
    expect(desktop.performed).toHaveLength(1);
    expect(desktop.performed[0]).toMatchObject({ x: 5, y: 6, modifiers: ["super"] });
    expect(outcome.action).toMatchObject({ x: 5, y: 6, modifiers: ["super"] });
    expect(controller.record.events().find((e) => e.kind === "action")?.action).toMatchObject({ x: 5, y: 6, modifiers: ["super"] });
  });

  it("does not let a caller's later edit change the action in flight", async () => {
    const desktop = new RecordingDesktop();
    const controller = new ComputerUseController({ desktop, settleMs: 0, screenshotAfterAction: false });
    const action = { type: "move", x: 5, y: 6 } as { type: "move"; x: number; y: number };
    const pending = controller.perform(action);
    action.x = 700;
    await pending;
    expect(desktop.performed[0]).toMatchObject({ x: 5, y: 6 });
  });
});

describe("r3 controller: one lifetime per native batch (lens #3570 P2-5)", () => {
  it("stops a native batch when Stop lands during an action's post-action capture", async () => {
    const desktop = new RecordingDesktop();
    const shot = deferred<Uint8Array>();
    const entered = deferred();
    desktop.screenshot = async () => { entered.resolve(); return shot.promise; };
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const click = { type: "click", x: 1, y: 1, button: "left", clicks: 1 } as const;
    const pending = performNativeCall(controller, "computer", () => [click, { ...click, x: 2 }]);
    await entered.promise;
    await controller.stop();
    shot.resolve(TEST_PNG);
    const outcome = await pending;
    expect(outcome.ok).toBe(false);
    expect(outcome.pngBase64).toBeUndefined();
    expect(desktop.performed).toHaveLength(1);
    expect(desktop.isRunning()).toBe(false);
  });

  it("stops a native batch after a take-over that started and ended between its actions", async () => {
    const desktop = new RecordingDesktop();
    const shot = deferred<Uint8Array>();
    const entered = deferred();
    desktop.screenshot = async () => { entered.resolve(); return shot.promise; };
    const controller = new ComputerUseController({ desktop, settleMs: 0, viewerOnTakeover: false });
    const click = { type: "click", x: 1, y: 1, button: "left", clicks: 1 } as const;
    const pending = performNativeCall(controller, "computer", () => [click, { ...click, x: 2 }], { approvalDecided: true });
    await entered.promise;
    await controller.startTakeover();
    await controller.endTakeover();
    shot.resolve(TEST_PNG);
    const outcome = await pending;
    expect(outcome.ok).toBe(false);
    expect(desktop.performed).toHaveLength(1);
  });
});

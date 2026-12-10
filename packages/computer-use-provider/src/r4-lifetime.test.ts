/**
 * r4 lifetime lane: the r3 lens findings on take-over set-up (lens-4435 P2-1) and on a Stop ending the
 * whole vendor-native run (lens-4437 P2, lens-4443 P3-3). Fakes only: a recording desktop and scripted
 * vendor replies; every interleaving is driven by deferred promises, never by timers.
 */
import { describe, expect, it } from "vitest";

import { DesktopBootOvertakenError } from "./boot-overtaken.js";
import { ComputerUseController, ComputerUseRefusedError } from "./controller.js";
import type { ComputerViewerEndpoint } from "./desktop.js";
import { DockerDesktop } from "./docker-desktop.js";
import { runAnthropicComputerUse } from "./native-anthropic.js";
import { runGeminiComputerUse } from "./native-gemini.js";
import { runOpenAIComputerUse } from "./native-openai.js";
import type { ComputerUsePolicy } from "./policy.js";
import { RecordingDesktop } from "./test-desktop.test-support.js";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const settled = <T>(promise: Promise<T>) => promise.then((value) => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }));

const kinds = (controller: ComputerUseController) => controller.record.events().map((event) => event.kind);
const sessionsStarted = (controller: ComputerUseController) => kinds(controller).filter((kind) => kind === "session.started").length;
const click = { type: "click", x: 1, y: 1, button: "left", clicks: 1 } as const;
const RUN_CHANGED = "desktop control changed during the run";

/**
 * Scripted vendor replies. Request `gate` (1-based) waits: `sent` resolves when the request is made and
 * the reply is held until `release` resolves.
 */
function gatedFetch(responses: readonly unknown[], gate?: number) {
  let requests = 0;
  const sent = deferred();
  const release = deferred();
  const fetchImpl = (async () => {
    const index = requests++;
    if (index + 1 === gate) {
      sent.resolve();
      await release.promise;
    }
    const response = responses[index];
    if (response === undefined) throw new Error(`no response for request ${index + 1}`);
    return new Response(JSON.stringify(response), { status: 200 });
  }) as typeof fetch;
  return { fetch: fetchImpl, requests: () => requests, sent: sent.promise, release: () => release.resolve() };
}

/** A desktop whose `nth` screenshot waits until the test releases it. */
function deferredShotDesktop(nth: number) {
  const desktop = new RecordingDesktop();
  const entered = deferred();
  const release = deferred();
  const capture = desktop.screenshot.bind(desktop);
  let shots = 0;
  desktop.screenshot = async () => {
    if (++shots === nth) {
      entered.resolve();
      await release.promise;
    }
    return capture();
  };
  return { desktop, entered: entered.promise, release: () => release.resolve() };
}

const anthropicUse = (id: string, x: number) => ({ type: "tool_use", id, name: "left_click", toolset_name: "computer", input: { coordinate: [x, 20] } });
const anthropicReply = (...uses: unknown[]) => ({ stop_reason: "tool_use", content: uses });
const anthropicDone = { stop_reason: "end_turn", content: [{ type: "text", text: "done" }] };
const openaiCall = (id: string, x: number, checks: unknown[] = []) => ({ type: "computer_call", call_id: id, actions: [{ type: "click", x, y: 20 }], pending_safety_checks: checks });
const openaiReply = (id: string, ...calls: unknown[]) => ({ id, output: calls });
const openaiDone = { id: "done", output: [{ type: "message", content: [{ type: "output_text", text: "done" }] }] };
const geminiClick = (x: number, args: Record<string, unknown> = {}) => ({ functionCall: { name: "click", args: { x, y: 20, ...args } } });
const geminiReply = (...parts: unknown[]) => ({ candidates: [{ content: { parts } }] });
const geminiDone = geminiReply({ text: "done" });
const geminiOptions = { url: "https://gemini.test/generateContent", headers: async () => ({}), task: "t" };

type Vendor = "Anthropic" | "OpenAI" | "Gemini";

function run(vendor: Vendor, controller: ComputerUseController, fetchImpl: typeof fetch, signal?: AbortSignal) {
  const extra = signal !== undefined ? { signal } : {};
  if (vendor === "Anthropic") return runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: fetchImpl, ...extra });
  if (vendor === "OpenAI") return runOpenAIComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: fetchImpl, ...extra });
  return runGeminiComputerUse({ controller, ...geminiOptions, fetch: fetchImpl, ...extra });
}

/** A reply with one click at `x`. */
function oneClick(vendor: Vendor, x: number): unknown {
  if (vendor === "Anthropic") return anthropicReply(anthropicUse(`a${x}`, x));
  if (vendor === "OpenAI") return openaiReply(`r${x}`, openaiCall(`c${x}`, x));
  return geminiReply(geminiClick(x));
}

/** A reply with two clicks, at `x` and `x + 1`, as two calls (blocks) of the one reply. */
function twoClicks(vendor: Vendor, x: number): unknown {
  if (vendor === "Anthropic") return anthropicReply(anthropicUse(`a${x}`, x), anthropicUse(`b${x}`, x + 1));
  if (vendor === "OpenAI") return openaiReply(`r${x}`, openaiCall(`c${x}`, x), openaiCall(`d${x}`, x + 1));
  return geminiReply(geminiClick(x), geminiClick(x + 1));
}

const done = (vendor: Vendor) => (vendor === "Anthropic" ? anthropicDone : vendor === "OpenAI" ? openaiDone : geminiDone);
const VENDORS: readonly Vendor[] = ["Anthropic", "OpenAI", "Gemini"];

describe("lens-4437 P2: a Stop ends the whole native run, not only the current call", () => {
  for (const vendor of VENDORS) {
    it(`${vendor}: a Stop while the next vendor request is in flight runs nothing from its reply and does not start the desktop again`, async () => {
      const desktop = new RecordingDesktop();
      const controller = new ComputerUseController({ desktop, settleMs: 0 });
      const wire = gatedFetch([oneClick(vendor, 10), oneClick(vendor, 30), done(vendor)], 2);
      const pending = run(vendor, controller, wire.fetch);
      await wire.sent;
      expect(desktop.performed).toHaveLength(1); // turn 1 ran
      await controller.stop();
      wire.release();
      const result = await pending;
      expect(result).toMatchObject({ finished: false, stopReason: RUN_CHANGED });
      expect(desktop.performed).toHaveLength(1); // the first click only
      expect(sessionsStarted(controller)).toBe(1);
      expect(desktop.isRunning()).toBe(false);
      expect(wire.requests()).toBe(2);
      expect(kinds(controller).at(-1)).toBe("session.stopped");
    });

    it(`${vendor}: a Stop during the first call of a two-call reply leaves the second unperformed`, async () => {
      // Screenshot 1 for Gemini is the task's opening screenshot; the first click's post-action capture is next.
      const { desktop, entered, release } = deferredShotDesktop(vendor === "Gemini" ? 2 : 1);
      const controller = new ComputerUseController({ desktop, settleMs: 0 });
      const wire = gatedFetch([twoClicks(vendor, 10), done(vendor)]);
      const pending = run(vendor, controller, wire.fetch);
      await entered;
      await controller.stop();
      release();
      const result = await pending;
      expect(result).toMatchObject({ finished: false, stopReason: RUN_CHANGED });
      expect(desktop.performed).toHaveLength(1); // the first click only
      expect(sessionsStarted(controller)).toBe(1);
      expect(desktop.isRunning()).toBe(false);
      expect(wire.requests()).toBe(1);
      // The held post-action capture is released after the Stop: it is not stored (lens-5357 P3-2), even a
      // macrotask later (lens-5449 P3-1).
      await new Promise((resolve) => setImmediate(resolve));
      expect(kinds(controller).at(-1)).toBe("session.stopped");
      expect(kinds(controller).filter((kind) => kind === "screenshot")).toHaveLength(vendor === "Gemini" ? 1 : 0);
    });
  }

  for (const vendor of ["OpenAI", "Gemini"] as const) {
    it(`${vendor}: a flagged call in a reply that arrives after a Stop is not put to the approver`, async () => {
      const desktop = new RecordingDesktop();
      let asked = 0;
      const policy: ComputerUsePolicy = { approve: () => { asked += 1; return true; } };
      const controller = new ComputerUseController({ desktop, settleMs: 0, policy });
      const flagged = vendor === "OpenAI"
        ? openaiReply("r2", openaiCall("c2", 30, [{ id: "s1", code: "malicious_instructions", message: "check" }]))
        : geminiReply(geminiClick(30, { safety_decision: { decision: "require_confirmation", explanation: "check" } }));
      const wire = gatedFetch([oneClick(vendor, 10), flagged, done(vendor)], 2);
      const pending = run(vendor, controller, wire.fetch);
      await wire.sent;
      await controller.stop();
      wire.release();
      const result = await pending;
      expect(asked).toBe(0);
      expect(result).toMatchObject({ finished: false, stopReason: RUN_CHANGED });
      expect(desktop.performed).toHaveLength(1);
      expect(sessionsStarted(controller)).toBe(1);
    });

    it(`${vendor}: a Stop during the confirmation that the approver then declines still reads as a Stop (lens-4437 P3-g)`, async () => {
      const desktop = new RecordingDesktop();
      let controller!: ComputerUseController;
      const policy: ComputerUsePolicy = { approve: async () => { await controller.stop(); return false; } };
      controller = new ComputerUseController({ desktop, settleMs: 0, policy });
      const flagged = vendor === "OpenAI"
        ? openaiReply("r1", openaiCall("c1", 30, [{ id: "s1", code: "malicious_instructions", message: "check" }]))
        : geminiReply(geminiClick(30, { safety_decision: { decision: "require_confirmation", explanation: "check" } }));
      const wire = gatedFetch([flagged, done(vendor)]);
      const result = await run(vendor, controller, wire.fetch);
      expect(result).toMatchObject({ finished: false, stopReason: RUN_CHANGED });
      expect(desktop.performed).toEqual([]);
      expect(sessionsStarted(controller)).toBe(1);
    });
  }

  it("Anthropic: a Stop during the pointer query of a coordinate-free click runs neither the click nor a second query", async () => {
    // The first click fails, so the second, coordinate-free, needs the pointer read first.
    const desktop = new RecordingDesktop() as RecordingDesktop & { cursorPosition?: () => Promise<{ x: number; y: number }> };
    const point = deferred<{ x: number; y: number }>();
    const entered = deferred();
    let queries = 0;
    desktop.cursorPosition = async () => { queries += 1; entered.resolve(); return point.promise; };
    const perform = desktop.perform.bind(desktop);
    let calls = 0;
    desktop.perform = async (action) => {
      if (++calls === 1) throw new Error("xdotool failed");
      await perform(action);
    };
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const free = { type: "tool_use", id: "f", name: "left_click", toolset_name: "computer", input: {} };
    const wire = gatedFetch([anthropicReply(anthropicUse("a", 10)), anthropicReply(free), anthropicReply(free), anthropicDone]);
    const pending = runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: wire.fetch });
    await entered.promise;
    // Stop drains pending input, so the query answers while Stop is under way (the lifetime has already changed).
    const stopping = controller.stop();
    point.resolve({ x: 5, y: 5 });
    await stopping;
    const result = await pending;
    expect(result).toMatchObject({ finished: false, stopReason: RUN_CHANGED });
    expect(desktop.performed).toEqual([]);
    expect(queries).toBe(1);
    expect(sessionsStarted(controller)).toBe(1);
    expect(wire.requests()).toBe(2);
  });

  it("Gemini: the run's signal reaches each call, so a capture cancelled mid-call is not stored (lens-4437 P3-g)", async () => {
    const { desktop, entered, release } = deferredShotDesktop(2);
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const abort = new AbortController();
    const wire = gatedFetch([oneClick("Gemini", 10), done("Gemini")]);
    const pending = settled(run("Gemini", controller, wire.fetch, abort.signal));
    await entered;
    abort.abort();
    release();
    const result = await pending;
    expect(result.error).toMatchObject({ name: "AbortError" }); // the run's own cancellation, not any error (lens-5357 P3-1)
    expect(kinds(controller).filter((kind) => kind === "screenshot")).toHaveLength(1); // the opening screenshot only
    expect(wire.requests()).toBe(1);
  });
});

describe("lens-4435 CHECK (ii): stop() changes the lifetime at once, before the desktop has stopped", () => {
  it("bumps the lifetime synchronously with no take-over active, so a batch in flight sees the Stop", async () => {
    const desktop = new RecordingDesktop();
    const removal = deferred();
    const stopDesktop = desktop.stop.bind(desktop);
    desktop.stop = async () => { await removal.promise; await stopDesktop(); };
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    await controller.start();
    const before = controller.lifetime;
    const stopping = controller.stop();
    expect(controller.lifetime).not.toBe(before);
    removal.resolve();
    await stopping;
  });
});

describe("lens-4435 P2-1: a take-over whose set-up fails fails closed", () => {
  it("keeps the take-over, with no viewer, when the viewer cannot open; only endTakeover hands back", async () => {
    const desktop = new RecordingDesktop();
    desktop.openViewer = async () => { throw new Error("vnc port busy"); };
    const controller = new ComputerUseController({ desktop, settleMs: 0, screenshotAfterAction: false });
    await expect(controller.startTakeover("agent misbehaving")).rejects.toThrow("vnc port busy");
    expect(controller.takeoverActive).toBe(true);
    await expect(controller.perform(click)).rejects.toThrow(ComputerUseRefusedError);
    await expect(controller.perform({ type: "screenshot" })).rejects.toThrow(ComputerUseRefusedError);
    expect(desktop.performed).toEqual([]);
    expect(desktop.screenshots).toBe(0);
    // A second request reports the take-over in force, without a viewer.
    expect(await controller.startTakeover()).toEqual({});
    expect(kinds(controller)).toEqual(["session.started", "takeover.started", "action.refused", "action.refused"]);
    await controller.endTakeover();
    expect(controller.takeoverActive).toBe(false);
    expect(kinds(controller).at(-1)).toBe("takeover.ended");
    await controller.perform(click);
    expect(desktop.performed).toHaveLength(1);
  });

  it("keeps the take-over when the desktop cannot start, and records that it is in force", async () => {
    const desktop = new RecordingDesktop();
    desktop.start = async () => { throw new Error("no sandbox"); };
    const controller = new ComputerUseController({ desktop, settleMs: 0, viewerOnTakeover: false });
    await expect(controller.startTakeover()).rejects.toThrow("no sandbox");
    expect(controller.takeoverActive).toBe(true);
    await expect(controller.perform(click)).rejects.toThrow();
    expect(desktop.performed).toEqual([]);
    const started = controller.record.events().filter((event) => event.kind === "takeover.started");
    expect(started).toHaveLength(1);
    expect(started[0]?.detail).toContain("no sandbox");
    await controller.endTakeover();
    expect(controller.takeoverActive).toBe(false);
    expect(kinds(controller).at(-1)).toBe("takeover.ended");
  });

  it("a second startTakeover while the first is being set up gets the first's viewer, not an early {}", async () => {
    const desktop = new RecordingDesktop();
    const open = deferred<ComputerViewerEndpoint>();
    const entered = deferred();
    let opened = 0;
    desktop.openViewer = async () => { opened += 1; entered.resolve(); return open.promise; };
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const first = controller.startTakeover();
    await entered.promise;
    let secondDone = false;
    const second = controller.startTakeover().finally(() => { secondDone = true; });
    await Promise.resolve();
    await Promise.resolve();
    expect(secondDone).toBe(false);
    const viewer: ComputerViewerEndpoint = { protocol: "vnc", host: "127.0.0.1", port: 5901, password: "p", close: async () => {} };
    open.resolve(viewer);
    expect(await first).toEqual({ viewer });
    expect(await second).toEqual({ viewer });
    expect(opened).toBe(1);
  });

  it("a second startTakeover joins a set-up that then fails: both reject and the take-over stays", async () => {
    const desktop = new RecordingDesktop();
    const open = deferred<ComputerViewerEndpoint>();
    const entered = deferred();
    desktop.openViewer = async () => { entered.resolve(); return open.promise; };
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const first = settled(controller.startTakeover());
    await entered.promise;
    const second = settled(controller.startTakeover());
    open.reject(new Error("vnc port busy"));
    // Both carry the set-up's own error, so the second really joined it (lens-5358 P3).
    expect((await first).error).toMatchObject({ message: expect.stringMatching(/vnc port busy/) });
    expect((await second).error).toMatchObject({ message: expect.stringMatching(/vnc port busy/) });
    expect(controller.takeoverActive).toBe(true);
    expect(kinds(controller).filter((kind) => kind === "takeover.ended")).toEqual([]);
  });

  it("a take-over handed back during its set-up is not joined by a later request", async () => {
    const desktop = new RecordingDesktop();
    const open = deferred<ComputerViewerEndpoint>();
    const entered = deferred();
    let closed = 0;
    let closedCurrent = 0;
    let opens = 0;
    desktop.openViewer = async () => {
      opens += 1;
      if (opens === 1) { entered.resolve(); return open.promise; }
      return { protocol: "vnc", host: "127.0.0.1", port: 5902, password: "p", close: async () => { closedCurrent += 1; } };
    };
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const first = controller.startTakeover();
    await entered.promise;
    await controller.endTakeover();
    const second = await controller.startTakeover();
    expect(second.viewer?.port).toBe(5902);
    expect(controller.takeoverActive).toBe(true);
    open.resolve({ protocol: "vnc", host: "127.0.0.1", port: 5901, password: "p", close: async () => { closed += 1; } });
    expect(await first).toEqual({});
    expect(closed).toBe(1);
    expect(closedCurrent).toBe(0); // only the stale viewer was closed (lens-5358 P3)
    expect(controller.takeoverActive).toBe(true);
  });
});

describe("review r4: a Stop while the run is starting the desktop", () => {
  it.each(VENDORS)("%s: ends the run without starting the desktop a second time or capturing a screenshot", async (vendor) => {
    const desktop = new RecordingDesktop();
    const entered = deferred();
    const release = deferred();
    const boot = desktop.start.bind(desktop);
    const halt = desktop.stop.bind(desktop);
    let starts = 0;
    let shots = 0;
    let booted = false;
    let stopsAfterBoot = 0;
    desktop.start = async () => {
      if (++starts === 1) {
        entered.resolve();
        await release.promise;
      }
      await boot();
      booted = true;
    };
    desktop.stop = async () => {
      if (booted) stopsAfterBoot += 1;
      await halt();
    };
    const capture = desktop.screenshot.bind(desktop);
    desktop.screenshot = async () => { shots += 1; return capture(); };
    const controller = new ComputerUseController({ desktop });
    const vendorFetch = gatedFetch([oneClick(vendor, 5), done(vendor)]);
    const result = run(vendor, controller, vendorFetch.fetch);
    // lens-5358 P2 (a): wait until the run is inside desktop.start, so the Stop lands while the boot is in flight.
    await entered.promise;
    expect(starts).toBe(1);
    await controller.stop();
    release.resolve();
    expect(await result).toMatchObject({ finished: false, stopReason: RUN_CHANGED });
    expect(starts).toBe(1);
    expect(shots).toBe(0);
    expect(vendorFetch.requests()).toBe(0);
    expect(desktop.performed).toEqual([]);
    expect(kinds(controller)).not.toContain("screenshot");
    // lens-5358 P2 (b): the boot that finished after the Stop is torn down, not left running.
    expect(booted).toBe(true);
    expect(stopsAfterBoot).toBe(1); // exactly one teardown (lens-5449 P3-2)
    expect(desktop.isRunning()).toBe(false);
    expect(kinds(controller)).not.toContain("session.started");
  });

  it("an action whose implicit start a Stop overtakes is refused and recorded, and the late boot is torn down", async () => {
    const desktop = new RecordingDesktop();
    const entered = deferred();
    const release = deferred();
    const boot = desktop.start.bind(desktop);
    desktop.start = async () => {
      entered.resolve();
      await release.promise;
      await boot();
    };
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const pending = settled(controller.perform(click));
    await entered.promise;
    await controller.stop();
    release.resolve();
    expect((await pending).error).toBeInstanceOf(ComputerUseRefusedError);
    expect(desktop.performed).toEqual([]);
    expect(desktop.isRunning()).toBe(false);
    expect(kinds(controller)).toEqual(["action.refused"]);
  });

  it("controller.start() overtaken by a Stop rejects, tears the late boot down, and a later start boots afresh", async () => {
    const desktop = new RecordingDesktop();
    const entered = deferred();
    const release = deferred();
    const teardown = deferred();
    const boot = desktop.start.bind(desktop);
    const halt = desktop.stop.bind(desktop);
    let starts = 0;
    let stops = 0;
    const log: string[] = [];
    desktop.start = async () => {
      const n = ++starts;
      log.push(`start ${n}`);
      if (n === 1) {
        entered.resolve();
        await release.promise;
      }
      await boot();
      log.push(`booted ${n}`);
    };
    desktop.stop = async () => {
      const n = ++stops;
      log.push(`stop ${n}`);
      if (n === 2) await teardown.promise; // the late boot's teardown
      await halt();
      log.push(`stopped ${n}`);
    };
    const controller = new ComputerUseController({ desktop });
    const starting = settled(controller.start());
    await entered.promise;
    await controller.stop();
    release.resolve();
    // A start asked for after the Stop must not boot until the stale boot's teardown has finished.
    const again = controller.start();
    await new Promise((resolve) => setImmediate(resolve));
    expect(log).toEqual(["start 1", "stop 1", "stopped 1", "booted 1", "stop 2"]);
    teardown.resolve();
    expect((await starting).error).toBeInstanceOf(DesktopBootOvertakenError);
    expect((await starting).error).toMatchObject({ message: expect.stringMatching(/stopped while it was starting/) });
    await again;
    expect(log).toEqual(["start 1", "stop 1", "stopped 1", "booted 1", "stop 2", "stopped 2", "start 2", "booted 2"]);
    expect(desktop.isRunning()).toBe(true);
    expect(kinds(controller)).toEqual(["session.started"]);
  });
});

describe("r5 self-review: a Stop during the boot, on the real backend and around take-overs", () => {
  it("DockerDesktop: the late-boot teardown joins the Stop's removal, so the container is removed once and Stop resolves", async () => {
    const ok = { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false };
    const entered = deferred();
    const release = deferred();
    let rms = 0;
    let removed = false;
    const runner = async (argv: readonly string[]) => {
      if (argv[1] === "run") {
        entered.resolve();
        await release.promise;
        return { ...ok, stdout: new TextEncoder().encode("a".repeat(64)) };
      }
      if (argv[1] === "rm") {
        rms += 1;
        await new Promise((resolve) => setImmediate(resolve));
        // A daemon answers a second removal of the same container with an error.
        if (removed) return { ...ok, code: 1, stderr: "Error response from daemon: removal of container already in progress" };
        removed = true;
        return ok;
      }
      return ok;
    };
    const desktop = new DockerDesktop({ runner, name: "r5" });
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const starting = settled(controller.start());
    await entered.promise;
    const stopping = settled(controller.stop());
    release.resolve();
    expect((await stopping).error).toBeUndefined();
    expect((await starting).error).toBeInstanceOf(DesktopBootOvertakenError);
    expect(rms).toBe(1);
    expect(desktop.isRunning()).toBe(false);
  });

  it("a boot that fails after a Stop is stopped again, and rejects as overtaken with the boot's error as its cause (lens-5448 P2)", async () => {
    const desktop = new RecordingDesktop();
    const entered = deferred();
    const fail = deferred();
    let stops = 0;
    const halt = desktop.stop.bind(desktop);
    desktop.start = async () => { entered.resolve(); await fail.promise; };
    desktop.stop = async () => { stops += 1; await halt(); };
    // The failed boot leaves the fake marked running, as a half-started container would be.
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const starting = settled(controller.start());
    await entered.promise;
    await controller.stop();
    expect(stops).toBe(1);
    (desktop as unknown as { running: boolean }).running = true;
    fail.reject(new Error("could not start the desktop container"));
    expect((await starting).error).toBeInstanceOf(DesktopBootOvertakenError);
    expect((await starting).error).toMatchObject({ cause: { message: "could not start the desktop container" } });
    expect(stops).toBe(2);
    expect(desktop.isRunning()).toBe(false);
  });

  it.each(VENDORS)("%s: a real start failure during a take-over (no Stop) is reported, not read as a control change", async (vendor) => {
    const desktop = new RecordingDesktop();
    const entered = deferred();
    const fail = deferred();
    let starts = 0;
    desktop.start = async () => {
      if (++starts === 1) { entered.resolve(); await fail.promise; }
    };
    const controller = new ComputerUseController({ desktop, settleMs: 0, viewerOnTakeover: false });
    const wire = gatedFetch([oneClick(vendor, 5), done(vendor)]);
    const result = settled(run(vendor, controller, wire.fetch));
    await entered.promise;
    const takeover = settled(controller.startTakeover());
    fail.reject(new Error("could not start the desktop container: Build it first"));
    expect((await result).error).toMatchObject({ message: expect.stringMatching(/Build it first/) });
    await takeover;
    expect(wire.requests()).toBe(0);
    expect(desktop.performed).toEqual([]);
  });

  it("a take-over that a Stop overtakes during the boot resolves {} and leaves no take-over in force", async () => {
    const desktop = new RecordingDesktop();
    const entered = deferred();
    const release = deferred();
    const boot = desktop.start.bind(desktop);
    desktop.start = async () => { entered.resolve(); await release.promise; await boot(); };
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const takeover = settled(controller.startTakeover());
    await entered.promise;
    await controller.stop();
    release.resolve();
    expect(await takeover).toEqual({ value: {}, error: undefined });
    expect(controller.takeoverActive).toBe(false);
    expect(desktop.isRunning()).toBe(false);
    expect(kinds(controller)).not.toContain("takeover.started");
  });
});

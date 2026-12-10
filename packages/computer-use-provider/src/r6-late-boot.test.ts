/**
 * r6 late-boot lane: the r5 lens findings on a Stop that overtakes the desktop boot (lens-5448, lens-5449).
 * Fakes only: a recording desktop, a scripted container CLI, and scripted vendor replies; every interleaving
 * is driven by deferred promises (and, for the bounded wait, by fake timers).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DesktopBootOvertakenError } from "./boot-overtaken.js";
import type { CommandResult } from "./command-runner.js";
import { ComputerUseController, ComputerUseRefusedError } from "./controller.js";
import { DockerDesktop } from "./docker-desktop.js";
import { performNativeCall } from "./native.js";
import { runAnthropicComputerUse } from "./native-anthropic.js";
import { runGeminiComputerUse } from "./native-gemini.js";
import { runOpenAIComputerUse } from "./native-openai.js";
import { RecordingDesktop } from "./test-desktop.test-support.js";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const settled = <T>(promise: Promise<T>) => promise.then((value) => ({ value, error: undefined as unknown }), (error: unknown) => ({ value: undefined, error }));
const macrotask = () => new Promise((resolve) => setImmediate(resolve));
const kinds = (controller: ComputerUseController) => controller.record.events().map((event) => event.kind);
const click = { type: "click", x: 1, y: 1, button: "left", clicks: 1 } as const;
const RUN_CHANGED = "desktop control changed during the run";
/** How long a start after a Stop waits for a boot that Stop overtook (boot-overtaken.ts). */
const OVERTAKEN_BOOT_WAIT_MS = 30_000;

type Vendor = "Anthropic" | "OpenAI" | "Gemini";
const VENDORS: readonly Vendor[] = ["Anthropic", "OpenAI", "Gemini"];

/** Scripted vendor replies, counted. */
function scriptedFetch(responses: readonly unknown[]) {
  let requests = 0;
  const fetchImpl = (async () => {
    const response = responses[requests++];
    if (response === undefined) throw new Error(`no response for request ${requests}`);
    return new Response(JSON.stringify(response), { status: 200 });
  }) as typeof fetch;
  return { fetch: fetchImpl, requests: () => requests };
}

function oneClick(vendor: Vendor): unknown {
  if (vendor === "Anthropic") return { stop_reason: "tool_use", content: [{ type: "tool_use", id: "a1", name: "left_click", toolset_name: "computer", input: { coordinate: [5, 20] } }] };
  if (vendor === "OpenAI") return { id: "r1", output: [{ type: "computer_call", call_id: "c1", actions: [{ type: "click", x: 5, y: 20 }], pending_safety_checks: [] }] };
  return { candidates: [{ content: { parts: [{ functionCall: { name: "click", args: { x: 5, y: 20 } } }] } }] };
}

function run(vendor: Vendor, controller: ComputerUseController, fetchImpl: typeof fetch) {
  if (vendor === "Anthropic") return runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: fetchImpl });
  if (vendor === "OpenAI") return runOpenAIComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: fetchImpl });
  return runGeminiComputerUse({ controller, url: "https://gemini.test/generateContent", headers: async () => ({}), task: "t", fetch: fetchImpl });
}

/**
 * A desktop whose first start waits for the test, so a Stop can land while it is in flight. `failStart`
 * makes that boot fail (as a container the Stop removed while it was starting would); `failTeardown`
 * makes every stop after the Stop's own one (the late-boot teardown) throw.
 */
function lateBootDesktop(options: { failStart?: Error; failTeardown?: Error } = {}) {
  const desktop = new RecordingDesktop();
  const entered = deferred();
  const release = deferred();
  const boot = desktop.start.bind(desktop);
  const halt = desktop.stop.bind(desktop);
  let starts = 0;
  let stops = 0;
  desktop.start = async () => {
    if (++starts === 1) {
      entered.resolve();
      await release.promise;
      // A half-started container is still there when its start fails.
      await boot();
      if (options.failStart !== undefined) throw options.failStart;
      return;
    }
    await boot();
  };
  desktop.stop = async () => {
    if (++stops >= 2 && options.failTeardown !== undefined) throw options.failTeardown;
    await halt();
  };
  return { desktop, entered: entered.promise, release: () => release.resolve(), starts: () => starts, stops: () => stops };
}

/** Collects unhandled rejections for the length of a test. */
function watchUnhandled() {
  const seen: unknown[] = [];
  const listener = (reason: unknown) => { seen.push(reason); };
  process.on("unhandledRejection", listener);
  return { seen, dispose: () => { process.off("unhandledRejection", listener); } };
}

const ok: CommandResult = { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false };

/**
 * A container daemon: `run` creates the container when the test releases it and then answers with its id;
 * `rm --force <name|id>` removes it, or answers "No such container" when there is none. `lostRms` makes the
 * first so many removals reach the daemon before `docker run` has created the container, so they answer
 * "No such container" and the container created afterwards is still there.
 */
function fakeDaemon(options: { lostRms?: number; failRms?: number } = {}) {
  const containerId = "b".repeat(64);
  const containers = new Map<string, string>(); // id -> name
  const log: string[] = [];
  const entered = deferred();
  const release = deferred();
  let lost = options.lostRms ?? 0;
  let failing = options.failRms ?? 0;
  const runner = async (argv: readonly string[]): Promise<CommandResult> => {
    const command = argv[1];
    if (command === "run") {
      log.push("run sent");
      entered.resolve();
      await release.promise;
      const name = argv[argv.indexOf("--name") + 1]!;
      containers.set(containerId, name);
      log.push("run returned");
      return { ...ok, stdout: new TextEncoder().encode(`${containerId}\n`) };
    }
    if (command === "rm") {
      const target = argv.at(-1)!;
      await macrotask();
      if (lost > 0) {
        lost -= 1;
        log.push(`rm ${target}: no such container (before create)`);
        return { ...ok, code: 1, stderr: `Error response from daemon: No such container: ${target}` };
      }
      if (failing > 0) {
        failing -= 1;
        log.push(`rm ${target}: daemon error`);
        return { ...ok, code: 1, stderr: "Error response from daemon: cannot remove container: device or resource busy" };
      }
      for (const [id, name] of containers) {
        if (id === target || name === target) {
          containers.delete(id);
          log.push(`rm ${target}: removed ${id.slice(0, 4)}`);
          return ok;
        }
      }
      log.push(`rm ${target}: no such container`);
      return { ...ok, code: 1, stderr: `Error response from daemon: No such container: ${target}` };
    }
    return ok; // exec probes: ready at once
  };
  return { runner, containerId, containers, log, entered: entered.promise, release: () => release.resolve() };
}

describe("lens-5449 P2-2: a Stop on a real daemon, whose removal reaches it before docker run created the container", () => {
  it("the late-boot path removes the container that run created afterwards, and the desktop is not left running", async () => {
    const daemon = fakeDaemon({ lostRms: 1 });
    const desktop = new DockerDesktop({ runner: daemon.runner, name: "r6" });
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const starting = settled(controller.start());
    await daemon.entered;
    const stopping = settled(controller.stop());
    daemon.release();
    const started = await starting;
    // r7 (self-review): the Stop's rm by name answered "No such container", so the Stop confirms by the id its
    // docker run returned, and that second rm removes the container; the Stop itself now confirms removal.
    expect((await stopping).error).toBeUndefined();
    const rms = daemon.log.filter((line) => line.startsWith("rm "));
    expect(rms).toHaveLength(2);
    expect(rms[0]).toMatch(/^rm r6: no such container \(before create\)/);
    expect(rms[1]).toBe(`rm ${daemon.containerId}: removed bbbb`);
    expect(daemon.containers.size).toBe(0);
    expect(desktop.isRunning()).toBe(false);
    expect(started.error).toBeInstanceOf(DesktopBootOvertakenError);
    expect(kinds(controller)).not.toContain("session.started");
  });

  it("the Stop's removal is never sent while docker run is still in flight (it joins the boot first)", async () => {
    const daemon = fakeDaemon();
    const desktop = new DockerDesktop({ runner: daemon.runner, name: "r6" });
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const starting = settled(controller.start());
    await daemon.entered;
    const stopping = settled(controller.stop());
    await macrotask();
    expect(daemon.log).toEqual(["run sent"]);
    daemon.release();
    expect((await stopping).error).toBeUndefined();
    expect((await starting).error).toBeInstanceOf(DesktopBootOvertakenError);
    expect(daemon.log[1]).toBe("run returned");
    expect(daemon.log.filter((line) => line.startsWith("rm "))).toEqual(["rm r6: removed bbbb"]);
    expect(daemon.containers.size).toBe(0);
    expect(desktop.isRunning()).toBe(false);
  });

  it.each(VENDORS)("%s: the run ends as a Stop, performs nothing, and leaves no container", async (vendor) => {
    const daemon = fakeDaemon({ lostRms: 1 });
    const desktop = new DockerDesktop({ runner: daemon.runner, name: "r6" });
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const wire = scriptedFetch([oneClick(vendor)]);
    const result = settled(run(vendor, controller, wire.fetch));
    await daemon.entered;
    const stopping = settled(controller.stop());
    daemon.release();
    expect((await result).value).toMatchObject({ finished: false, stopReason: RUN_CHANGED });
    await stopping;
    expect(wire.requests()).toBe(0);
    expect(daemon.containers.size).toBe(0);
    expect(desktop.isRunning()).toBe(false);
  });
});

describe("lens-5449 P2-1: errors in the late-boot teardown", () => {
  let unhandled: ReturnType<typeof watchUnhandled>;
  beforeEach(() => { unhandled = watchUnhandled(); });
  afterEach(() => { unhandled.dispose(); });

  it("(a) start() rejects with DesktopBootOvertakenError carrying the teardown error, with nothing unhandled", async () => {
    const teardownError = new Error("teardown: docker daemon unreachable");
    const fake = lateBootDesktop({ failTeardown: teardownError });
    const controller = new ComputerUseController({ desktop: fake.desktop, settleMs: 0 });
    const starting = settled(controller.start());
    await fake.entered;
    await controller.stop();
    fake.release();
    const { error } = await starting;
    expect(error).toBeInstanceOf(DesktopBootOvertakenError);
    expect((error as Error).cause).toBe(teardownError);
    expect(fake.stops()).toBe(2);
    await macrotask();
    expect(unhandled.seen).toEqual([]);
  });

  it("(b) the boot chain is released: a later start() boots and records the session", async () => {
    const fake = lateBootDesktop({ failTeardown: new Error("teardown failed") });
    const controller = new ComputerUseController({ desktop: fake.desktop, settleMs: 0 });
    const starting = settled(controller.start());
    await fake.entered;
    await controller.stop();
    fake.release();
    await starting;
    const again = await settled(controller.start());
    expect(again.error).toBeUndefined();
    expect(kinds(controller)).toEqual(["session.started"]);
    await macrotask();
    expect(unhandled.seen).toEqual([]);
  });

  it("(b) on DockerDesktop: a teardown rm that exits nonzero still releases the chain and rejects as overtaken", async () => {
    // The Stop's rm is lost (before create) and its rm by id hits a daemon error; the teardown's rm hits a daemon
    // error too; a later Stop removes it.
    const daemon = fakeDaemon({ lostRms: 1, failRms: 2 });
    const desktop = new DockerDesktop({ runner: daemon.runner, name: "r6" });
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const starting = settled(controller.start());
    await daemon.entered;
    const stopping = settled(controller.stop());
    daemon.release();
    const { error } = await starting;
    await stopping;
    expect(error).toBeInstanceOf(DesktopBootOvertakenError);
    expect(((error as Error).cause as Error).message).toMatch(/could not confirm removal/);
    // The leak is not hidden: the desktop still reports running, and the next Stop removes it.
    expect(desktop.isRunning()).toBe(true);
    expect((await settled(controller.stop())).error).toBeUndefined();
    expect(daemon.containers.size).toBe(0);
    expect(desktop.isRunning()).toBe(false);
    await macrotask();
    expect(unhandled.seen).toEqual([]);
  });

  it("an action whose implicit start's teardown fails is refused and recorded, not performed", async () => {
    const fake = lateBootDesktop({ failTeardown: new Error("teardown failed") });
    const controller = new ComputerUseController({ desktop: fake.desktop, settleMs: 0 });
    const pending = settled(controller.perform(click));
    await fake.entered;
    await controller.stop();
    fake.release();
    expect((await pending).error).toBeInstanceOf(ComputerUseRefusedError);
    expect(fake.desktop.performed).toEqual([]);
    expect(kinds(controller)).toEqual(["action.refused"]);
    await macrotask();
    expect(unhandled.seen).toEqual([]);
  });

  it.each(VENDORS)("(c) %s: the run ends as a Stop and performs nothing when the teardown fails", async (vendor) => {
    const fake = lateBootDesktop({ failTeardown: new Error("teardown failed") });
    const controller = new ComputerUseController({ desktop: fake.desktop, settleMs: 0 });
    const wire = scriptedFetch([oneClick(vendor)]);
    const result = settled(run(vendor, controller, wire.fetch));
    await fake.entered;
    await controller.stop();
    fake.release();
    expect(await result).toMatchObject({ value: { finished: false, stopReason: RUN_CHANGED }, error: undefined });
    expect(wire.requests()).toBe(0);
    expect(fake.desktop.performed).toEqual([]);
    expect(fake.desktop.screenshots).toBe(0);
    await macrotask();
    expect(unhandled.seen).toEqual([]);
  });
});

describe("lens-5448 P2: a boot that fails after a Stop ends like a Stop", () => {
  const bootError = new Error("could not start the desktop container: No such container: r6");

  it("start() rejects with DesktopBootOvertakenError and keeps the boot's error as its cause", async () => {
    const fake = lateBootDesktop({ failStart: bootError });
    const controller = new ComputerUseController({ desktop: fake.desktop, settleMs: 0 });
    const starting = settled(controller.start());
    await fake.entered;
    await controller.stop();
    fake.release();
    const { error } = await starting;
    expect(error).toBeInstanceOf(DesktopBootOvertakenError);
    expect((error as Error).cause).toBe(bootError);
    expect(fake.stops()).toBe(2); // the half-started desktop is stopped again
    expect(fake.desktop.isRunning()).toBe(false);
  });

  it("an action whose implicit start fails after a Stop is refused, not reported as a desktop failure", async () => {
    const fake = lateBootDesktop({ failStart: bootError });
    const controller = new ComputerUseController({ desktop: fake.desktop, settleMs: 0 });
    const pending = settled(controller.perform(click));
    await fake.entered;
    await controller.stop();
    fake.release();
    expect((await pending).error).toBeInstanceOf(ComputerUseRefusedError);
    expect(kinds(controller)).toEqual(["action.refused"]);
  });

  it.each(VENDORS)("%s: the run ends with the Stop's reason, not the boot error", async (vendor) => {
    const fake = lateBootDesktop({ failStart: bootError });
    const controller = new ComputerUseController({ desktop: fake.desktop, settleMs: 0 });
    const wire = scriptedFetch([oneClick(vendor)]);
    const result = settled(run(vendor, controller, wire.fetch));
    await fake.entered;
    await controller.stop();
    fake.release();
    expect(await result).toMatchObject({ value: { finished: false, stopReason: RUN_CHANGED }, error: undefined });
    expect(wire.requests()).toBe(0);
    expect(fake.desktop.performed).toEqual([]);
    expect(fake.desktop.isRunning()).toBe(false);
  });

  it("when both the boot and its teardown fail, the cause is an AggregateError holding both", async () => {
    const teardownError = new Error("teardown failed");
    const fake = lateBootDesktop({ failStart: bootError, failTeardown: teardownError });
    const controller = new ComputerUseController({ desktop: fake.desktop, settleMs: 0 });
    const starting = settled(controller.start());
    await fake.entered;
    await controller.stop();
    fake.release();
    const { error } = await starting;
    expect(error).toBeInstanceOf(DesktopBootOvertakenError);
    const cause = (error as Error).cause;
    expect(cause).toBeInstanceOf(AggregateError);
    expect((cause as AggregateError).errors).toEqual([bootError, teardownError]);
  });

  it("without a Stop, a failed boot is still reported as that failure", async () => {
    const desktop = new RecordingDesktop();
    desktop.start = async () => { throw bootError; };
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const { error } = await settled(controller.start());
    expect(error).toBe(bootError);
  });
});

describe("lens-5448 P3: perform, the take-over record, and a boot that never settles", () => {
  it("perform during a Stop is refused before the desktop is started and before the approver is asked", async () => {
    const desktop = new RecordingDesktop();
    const halt = desktop.stop.bind(desktop);
    const hold = deferred();
    let starts = 0;
    const boot = desktop.start.bind(desktop);
    desktop.start = async () => { starts += 1; await boot(); };
    desktop.stop = async () => { await hold.promise; await halt(); };
    let asked = 0;
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy: { approvalThreshold: "low", approve: () => { asked += 1; return true; } } });
    await controller.start();
    const stopping = controller.stop();
    const { error } = await settled(controller.perform(click));
    expect(error).toBeInstanceOf(ComputerUseRefusedError);
    expect((error as Error).message).toMatch(/stopping/);
    expect(asked).toBe(0);
    expect(starts).toBe(1);
    expect(kinds(controller)).toEqual(["session.started", "action.refused"]);
    hold.resolve();
    await stopping;
    expect(desktop.isRunning()).toBe(false);
  });

  it("the refusal during a Stop records a valid action with its risk, and an invalid one without its arguments", async () => {
    const desktop = new RecordingDesktop();
    const hold = deferred();
    const halt = desktop.stop.bind(desktop);
    desktop.stop = async () => { await hold.promise; await halt(); };
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    await controller.start();
    const stopping = controller.stop();
    await expect(controller.perform(click)).rejects.toThrow(ComputerUseRefusedError);
    await expect(controller.perform({ type: "hold_key", key: "a", duration: 99_999 })).rejects.toThrow(ComputerUseRefusedError);
    const refused = controller.record.events().filter((event) => event.kind === "action.refused");
    expect(refused).toHaveLength(2);
    expect(refused[0]).toMatchObject({ tool: "computer", action: click, risk: expect.any(String), detail: "the desktop session is stopping" });
    expect(refused[1]).toMatchObject({ tool: "computer", detail: "the desktop session is stopping" });
    expect(refused[1]).not.toHaveProperty("action");
    hold.resolve();
    await stopping;
  });

  it("a native call approved in a lifetime a completed Stop ended starts nothing and asks no one", async () => {
    const desktop = new RecordingDesktop();
    let starts = 0;
    const boot = desktop.start.bind(desktop);
    desktop.start = async () => { starts += 1; await boot(); };
    let asked = 0;
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy: { approvalThreshold: "low", approve: () => { asked += 1; return true; } } });
    await controller.start();
    const lifetime = controller.lifetime;
    await controller.stop();
    const outcome = await performNativeCall(controller, "native.click", () => [click], { lifetime });
    expect(outcome.ok).toBe(false);
    expect(starts).toBe(1);
    expect(asked).toBe(0);
    expect(desktop.isRunning()).toBe(false);
  });

  it("a take-over overtaken by a Stop during the boot records neither its start nor an end, and opens no viewer", async () => {
    const fake = lateBootDesktop();
    const controller = new ComputerUseController({ desktop: fake.desktop, settleMs: 0 });
    const takeover = settled(controller.startTakeover("a person"));
    await fake.entered;
    await controller.stop();
    fake.release();
    expect(await takeover).toEqual({ value: {}, error: undefined });
    const record = kinds(controller);
    expect(record.filter((kind) => kind === "takeover.ended")).toHaveLength(record.filter((kind) => kind === "takeover.started").length);
    expect(record).not.toContain("takeover.ended");
    expect(fake.desktop.viewersOpened).toBe(0);
    expect(controller.takeoverActive).toBe(false);
  });

  it("a take-over that did start and is then ended by a Stop records both its start and its end", async () => {
    const desktop = new RecordingDesktop();
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    await controller.startTakeover("a person");
    await controller.stop();
    expect(kinds(controller)).toEqual(["session.started", "takeover.started", "takeover.ended", "session.stopped"]);
    expect(desktop.viewersOpened).toBe(desktop.viewersClosed);
  });

  it("a take-over started while the previous one's viewer is still closing keeps its own end in the record (self-review P2)", async () => {
    const desktop = new RecordingDesktop();
    const closing = deferred();
    let opened = 0;
    const open = desktop.openViewer.bind(desktop);
    desktop.openViewer = async () => {
      const viewer = await open();
      return ++opened === 1 ? { ...viewer, close: async () => { await closing.promise; await viewer.close(); } } : viewer;
    };
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    await controller.startTakeover("A");
    const endingA = controller.endTakeover("A back");
    await controller.startTakeover("B");
    closing.resolve();
    await endingA;
    await controller.endTakeover("B back");
    const record = controller.record.events().filter((event) => event.kind.startsWith("takeover."));
    expect(record.map((event) => `${event.kind}:${event.detail}`)).toEqual(["takeover.started:A", "takeover.started:B", "takeover.ended:A back", "takeover.ended:B back"]);
  });

  describe("a desktop.start() that never settles", () => {
    beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
    afterEach(() => { vi.useRealTimers(); });

    it("blocks a later start only for the bounded wait after a Stop, and its late teardown spares the newer session", async () => {
      const desktop = new RecordingDesktop();
      const entered = deferred();
      const hang = deferred();
      const boot = desktop.start.bind(desktop);
      let starts = 0;
      desktop.start = async () => {
        if (++starts === 1) { entered.resolve(); await hang.promise; }
        await boot();
      };
      let stops = 0;
      const halt = desktop.stop.bind(desktop);
      desktop.stop = async () => { stops += 1; await halt(); };
      const controller = new ComputerUseController({ desktop, settleMs: 0 });
      const first = settled(controller.start());
      await entered.promise;
      await controller.stop();
      let againDone = false;
      const again = settled(controller.start()).then((outcome) => { againDone = true; return outcome; });
      await vi.advanceTimersByTimeAsync(OVERTAKEN_BOOT_WAIT_MS - 1);
      expect(starts).toBe(1); // still waiting for the overtaken boot
      expect(againDone).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await macrotask();
      expect(againDone).toBe(true);
      expect((await again).error).toBeUndefined();
      expect(starts).toBe(2);
      expect(desktop.isRunning()).toBe(true);
      // The hung boot settles late: it is still overtaken, but the desktop now belongs to the newer session.
      hang.resolve();
      expect((await first).error).toBeInstanceOf(DesktopBootOvertakenError);
      expect(stops).toBe(1); // only the Stop's own
      expect(desktop.isRunning()).toBe(true);
      expect(kinds(controller)).toEqual(["session.started"]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("a hung boot that settles after the newer session was stopped too is stopped, not left running (self-review P1)", async () => {
      const desktop = new RecordingDesktop();
      const entered = deferred();
      const hang = deferred();
      const boot = desktop.start.bind(desktop);
      let starts = 0;
      desktop.start = async () => {
        if (++starts === 1) { entered.resolve(); await hang.promise; }
        await boot();
      };
      const controller = new ComputerUseController({ desktop, settleMs: 0 });
      const first = settled(controller.start());
      await entered.promise;
      await controller.stop();
      const again = settled(controller.start());
      await vi.advanceTimersByTimeAsync(OVERTAKEN_BOOT_WAIT_MS);
      expect((await again).error).toBeUndefined();
      await controller.stop();
      expect(desktop.isRunning()).toBe(false);
      hang.resolve(); // the first boot finally brings the desktop up, after both Stops
      expect((await first).error).toBeInstanceOf(DesktopBootOvertakenError);
      expect(desktop.isRunning()).toBe(false);
    });

    it("without a Stop, a later start waits for a hung boot without any bound (the bound is only for overtaken boots)", async () => {
      const desktop = new RecordingDesktop();
      const entered = deferred();
      const hang = deferred();
      const boot = desktop.start.bind(desktop);
      let starts = 0;
      desktop.start = async () => {
        if (++starts === 1) { entered.resolve(); await hang.promise; }
        await boot();
      };
      const controller = new ComputerUseController({ desktop, settleMs: 0 });
      const first = controller.start();
      await entered.promise;
      let secondDone = false;
      const second = controller.start().then(() => { secondDone = true; });
      await vi.advanceTimersByTimeAsync(OVERTAKEN_BOOT_WAIT_MS * 4);
      await macrotask();
      expect(starts).toBe(1);
      expect(secondDone).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      hang.resolve();
      await first;
      await second;
      expect(starts).toBe(2);
      expect(kinds(controller)).toEqual(["session.started"]);
    });

    it("a boot that settles within the bound clears its timer", async () => {
      const fake = lateBootDesktop();
      const controller = new ComputerUseController({ desktop: fake.desktop, settleMs: 0 });
      const first = settled(controller.start());
      await fake.entered;
      await controller.stop();
      const again = controller.start();
      fake.release();
      await again;
      expect((await first).error).toBeInstanceOf(DesktopBootOvertakenError);
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

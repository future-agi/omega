/**
 * r7 shared-name lane: the r6 lens findings that only a real daemon shows (lens-5593..5596). One DockerDesktop keeps
 * ONE container name for its life, so a boot that a Stop stopped waiting for must never act on that name again: a
 * newer session's container may hold it. Fakes only: a container daemon that models the one shared name, several
 * `docker run`s (each held until the test releases it) and a container id per run. Fake timers drive the bound.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DesktopBootOvertakenError, OVERTAKEN_BOOT_WAIT_MS } from "./boot-overtaken.js";
import type { CommandResult } from "./command-runner.js";
import { ComputerUseController } from "./controller.js";
import { DockerDesktop } from "./docker-desktop.js";
import { isAppLookup, RecordingDesktop } from "./test-desktop.test-support.js";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const settled = <T>(promise: Promise<T>) => promise.then((value) => ({ value, error: undefined as unknown }), (error: unknown) => ({ value: undefined, error }));
const macrotask = () => new Promise((resolve) => setImmediate(resolve));
const flush = async () => { for (let i = 0; i < 10; i += 1) await macrotask(); };
const kinds = (controller: ComputerUseController) => controller.record.events().map((event) => event.kind);
const ok: CommandResult = { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false };
const NAME = "r7";

type RunOutcome = "create" | "fail" | "fail-after-create" | "timeout-after-create";
type RmFault = "fail" | "throw" | "timeout-after-remove";
type ExecFault = "not-ready" | "timeout" | "hold";

/**
 * A container daemon with one name space. Run n's container id is 64 times the n-th letter (a, b, c...). A held run
 * waits until `release(n, outcome)`: "create" creates the container and answers its id; "fail" answers an error and
 * creates nothing; "fail-after-create" leaves a half-created container and answers an error that still carries its id.
 * With `uniqueNames` (the default) a create whose name is taken answers a Conflict, as Docker does; without it, the
 * worst case, the late run's container exists next to the newer one. `failRms` names targets whose next removal hits
 * a daemon error. Every command is logged when SENT (before the daemon answers) and again when answered.
 */
function sharedNameDaemon(options: { uniqueNames?: boolean } = {}) {
  const uniqueNames = options.uniqueNames ?? true;
  const containers = new Map<string, string>(); // id -> name
  const sent: string[] = [];
  const log: string[] = [];
  const held = new Map<number, { entered: ReturnType<typeof deferred>; release: ReturnType<typeof deferred<RunOutcome>> }>();
  const rmFaults = new Map<string, RmFault[]>();
  const execFaults = new Map<number, ExecFault>();
  const heldExecs = new Map<number, { entered: ReturnType<typeof deferred>; release: ReturnType<typeof deferred> }>();
  let execs = 0;
  let runs = 0;
  const idOf = (n: number) => String.fromCharCode(96 + n).repeat(64);
  const short = (target: string) => (target.length === 64 ? `${target.slice(0, 4)}…` : target);
  const create = (n: number, name: string): string | undefined => {
    if (uniqueNames && [...containers.values()].includes(name)) {
      log.push(`run#${n}: conflict on ${name}`);
      return undefined;
    }
    containers.set(idOf(n), name);
    log.push(`run#${n}: created ${short(idOf(n))}`);
    return idOf(n);
  };
  const runner = async (argv: readonly string[]): Promise<CommandResult> => {
    const command = argv[1];
    if (command === "run") {
      const n = ++runs;
      sent.push(`run#${n}`);
      const name = argv[argv.indexOf("--name") + 1]!;
      const hold = held.get(n);
      let outcome: RunOutcome = "create";
      if (hold !== undefined) {
        hold.entered.resolve();
        outcome = await hold.release.promise;
      }
      if (outcome === "fail") {
        log.push(`run#${n}: failed`);
        return { ...ok, code: 125, stderr: "docker: Error response from daemon: failed to create task" };
      }
      const id = create(n, name);
      if (id === undefined) return { ...ok, code: 125, stderr: `docker: Error response from daemon: Conflict. The container name "/${name}" is already in use.` };
      if (outcome === "timeout-after-create") return { code: null, stdout: new Uint8Array(), stderr: "", timedOut: true };
      if (outcome === "fail-after-create") return { ...ok, code: 125, stdout: new TextEncoder().encode(`${id}\n`), stderr: "docker: Error response from daemon: failed to start" };
      return { ...ok, stdout: new TextEncoder().encode(`${id}\n`) };
    }
    if (command === "rm") {
      const target = argv.at(-1)!;
      sent.push(`rm ${short(target)}`);
      await macrotask();
      const fault = rmFaults.get(target)?.shift();
      if (fault === "fail") {
        log.push(`rm ${short(target)}: daemon error`);
        return { ...ok, code: 1, stderr: "Error response from daemon: cannot remove container: device or resource busy" };
      }
      if (fault === "throw") {
        log.push(`rm ${short(target)}: CLI failed to spawn`);
        throw new Error("spawn docker EPERM");
      }
      for (const [id, name] of containers) {
        if (id === target || name === target) {
          containers.delete(id);
          log.push(`rm ${short(target)}: removed ${short(id)}`);
          // The daemon removed it, but the CLI was killed at its timeout before it could say so.
          if (fault === "timeout-after-remove") return { code: null, stdout: new Uint8Array(), stderr: "", timedOut: true };
          return ok;
        }
      }
      log.push(`rm ${short(target)}: no such container`);
      return { ...ok, code: 1, stderr: `Error response from daemon: No such container: ${target}` };
    }
    if (command === "exec") {
      if (isAppLookup(argv)) return ok; // the start's look for the apps' programs
      const target = argv[2]!;
      const n = ++execs;
      sent.push(`exec ${short(target)}`);
      const fault = execFaults.get(n);
      if (fault === "hold") {
        const hold = heldExecs.get(n)!;
        hold.entered.resolve();
        await hold.release.promise;
      }
      if (fault === "timeout") return { code: null, stdout: new Uint8Array(), stderr: "", timedOut: true };
      if (fault === "not-ready") return { ...ok, code: 1 };
      const there = [...containers].some(([id, name]) => id === target || name === target);
      return there ? ok : { ...ok, code: 1, stderr: `Error response from daemon: No such container: ${target}` };
    }
    return ok; // logs
  };
  return {
    runner,
    containers,
    sent,
    log,
    idOf,
    /** Holds run n until `release(n, outcome)`; `entered(n)` settles once it is sent. */
    hold(n: number) { held.set(n, { entered: deferred(), release: deferred<RunOutcome>() }); },
    entered: (n: number) => held.get(n)!.entered.promise,
    release: (n: number, outcome: RunOutcome = "create") => held.get(n)!.release.resolve(outcome),
    failNextRm(target: string, times = 1) { rmFaults.set(target, Array<RmFault>(times).fill("fail")); },
    faultRm(target: string, ...faults: RmFault[]) { rmFaults.set(target, faults); },
    /** Exec n (counted from 1, probes included) answers with `fault`; "hold" waits for `releaseExec(n)`. */
    faultExec(n: number, fault: ExecFault) {
      execFaults.set(n, fault);
      if (fault === "hold") heldExecs.set(n, { entered: deferred(), release: deferred() });
    },
    execEntered: (n: number) => heldExecs.get(n)!.entered.promise,
    releaseExec: (n: number) => heldExecs.get(n)!.release.resolve(),
    runs: () => runs
  };
}

/** Lets a Stop that waits for a hung boot reach its bound, and lets what follows run. */
async function passTheBound() {
  await vi.advanceTimersByTimeAsync(OVERTAKEN_BOOT_WAIT_MS);
  await flush();
}

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => { vi.useRealTimers(); });

describe("lens-5596 P2-1: a hung docker run does not hang stop()", () => {
  it("the Stop returns once the bounded wait runs out, and leaves nothing running", async () => {
    const daemon = sharedNameDaemon();
    daemon.hold(1);
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    const first = settled(desktop.start());
    await daemon.entered(1);
    let stopped = false;
    const stopping = settled(desktop.stop()).then((outcome) => { stopped = true; return outcome; });
    await vi.advanceTimersByTimeAsync(OVERTAKEN_BOOT_WAIT_MS - 1);
    await flush();
    expect(stopped).toBe(false); // it still waits for the boot, inside the bound
    expect(daemon.sent).toEqual(["run#1"]); // and sends no removal while docker run is in flight
    await passTheBound();
    expect(stopped).toBe(true);
    expect((await stopping).error).toBeUndefined();
    expect(desktop.isRunning()).toBe(false);
    expect(daemon.sent).toEqual(["run#1", `rm ${NAME}`]); // the bounded Stop removes by name; nothing was there yet
    // The hung run creates its container afterwards: that boot's own late teardown removes it, by id.
    daemon.release(1);
    expect((await first).error).toBeInstanceOf(DesktopBootOvertakenError);
    expect(daemon.containers.size).toBe(0);
    expect(desktop.isRunning()).toBe(false);
    expect(daemon.sent.at(-1)).toBe("rm aaaa…");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a hung run that had already created its container is removed by the bounded Stop's removal by name", async () => {
    const daemon = sharedNameDaemon();
    daemon.hold(1);
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    const first = settled(desktop.start());
    await daemon.entered(1);
    daemon.containers.set(daemon.idOf(1), NAME); // created; the run's answer is what hangs
    const stopping = settled(desktop.stop());
    await passTheBound();
    expect((await stopping).error).toBeUndefined();
    expect(daemon.containers.size).toBe(0);
    daemon.release(1, "fail"); // the run finally answers (its container is gone)
    expect((await first).error).toBeInstanceOf(DesktopBootOvertakenError);
    expect(desktop.isRunning()).toBe(false);
    expect(daemon.sent.filter((line) => line.startsWith("exec"))).toEqual([]); // it never probed the shared name
  });

  it("two Stops during the hung run both return within the bound", async () => {
    const daemon = sharedNameDaemon();
    daemon.hold(1);
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    const first = settled(desktop.start());
    await daemon.entered(1);
    const one = settled(desktop.stop());
    const two = settled(desktop.stop());
    await passTheBound();
    expect((await one).error).toBeUndefined();
    expect((await two).error).toBeUndefined();
    expect(daemon.sent).toEqual(["run#1", `rm ${NAME}`]); // one removal by name: the second Stop found it confirmed (lens-5911 P3-3)
    expect(desktop.isRunning()).toBe(false);
    daemon.release(1);
    expect((await first).error).toBeInstanceOf(DesktopBootOvertakenError);
    expect(daemon.containers.size).toBe(0);
  });
});

describe("lens-5596 P2-3 and P2-2: a late boot never removes or probes a newer session's container", () => {
  /** An old boot hangs; a Stop; a newer session boots and runs; returns the desktop and the old boot's outcome. */
  async function newerSessionOverAHungBoot(options: { uniqueNames?: boolean } = {}) {
    const daemon = sharedNameDaemon(options);
    daemon.hold(1);
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    const first = settled(desktop.start());
    await daemon.entered(1);
    const stopping = settled(desktop.stop());
    await passTheBound();
    expect((await stopping).error).toBeUndefined();
    let newerDone = false;
    const newer = settled(desktop.start()).then((outcome) => { newerDone = true; return outcome; });
    await flush();
    expect(newerDone).toBe(true); // the newer start does not join the abandoned boot
    expect((await newer).error).toBeUndefined();
    expect(desktop.isRunning()).toBe(true);
    expect([...daemon.containers]).toEqual([[daemon.idOf(2), NAME]]);
    const sentBefore = daemon.sent.length;
    return { daemon, desktop, first, sentBefore };
  }

  it("the old run returns its own container: that one is removed by id, the newer one is untouched and still running", async () => {
    const { daemon, desktop, first, sentBefore } = await newerSessionOverAHungBoot({ uniqueNames: false });
    daemon.release(1);
    expect((await first).error).toBeInstanceOf(DesktopBootOvertakenError);
    expect([...daemon.containers]).toEqual([[daemon.idOf(2), NAME]]);
    expect(desktop.isRunning()).toBe(true);
    // The late boot sent one removal, by its own id, and nothing that names the shared container.
    expect(daemon.sent.slice(sentBefore)).toEqual(["rm aaaa…"]);
    // The desktop still drives the newer container, and a Stop removes it.
    await desktop.windowTitles();
    expect(daemon.sent.at(-1)).toBe(`exec ${NAME}`);
    expect((await settled(desktop.stop())).error).toBeUndefined();
    expect(daemon.containers.size).toBe(0);
  });

  it("on a daemon with unique names the old run conflicts: it removes nothing, and the newer container keeps running", async () => {
    const { daemon, desktop, first, sentBefore } = await newerSessionOverAHungBoot();
    daemon.release(1);
    expect((await first).error).toBeInstanceOf(DesktopBootOvertakenError);
    expect(daemon.log).toContain("run#1: conflict on r7");
    expect(daemon.sent.slice(sentBefore)).toEqual([]);
    expect([...daemon.containers]).toEqual([[daemon.idOf(2), NAME]]);
    expect(desktop.isRunning()).toBe(true);
  });

  it("an old run that fails late, after creating its container, removes only that container by id (lens-5596 P2, failing variant)", async () => {
    const { daemon, desktop, first, sentBefore } = await newerSessionOverAHungBoot({ uniqueNames: false });
    daemon.release(1, "fail-after-create");
    const { error } = await first;
    expect(error).toBeInstanceOf(DesktopBootOvertakenError);
    expect(daemon.sent.slice(sentBefore)).toEqual(["rm aaaa…"]);
    expect([...daemon.containers]).toEqual([[daemon.idOf(2), NAME]]);
    expect(desktop.isRunning()).toBe(true);
  });

  it("an old run that fails late without an id sends nothing at all", async () => {
    const { daemon, desktop, first, sentBefore } = await newerSessionOverAHungBoot();
    daemon.release(1, "fail");
    expect((await first).error).toBeInstanceOf(DesktopBootOvertakenError);
    expect(daemon.sent.slice(sentBefore)).toEqual([]);
    expect(desktop.isRunning()).toBe(true);
  });

  it("through the controller: the newer session keeps its running container when the old boot returns", async () => {
    const daemon = sharedNameDaemon({ uniqueNames: false });
    daemon.hold(1);
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const first = settled(controller.start());
    await daemon.entered(1);
    let stopped = false;
    const stopping = settled(controller.stop()).then((outcome) => { stopped = true; return outcome; });
    await passTheBound();
    expect(stopped).toBe(true);
    expect((await stopping).error).toBeUndefined();
    const newer = settled(controller.start());
    await passTheBound(); // the controller's own bounded wait for the boot the Stop overtook
    expect((await newer).error).toBeUndefined();
    expect(kinds(controller)).toEqual(["session.started"]);
    daemon.release(1);
    expect((await first).error).toBeInstanceOf(DesktopBootOvertakenError);
    await flush();
    expect([...daemon.containers]).toEqual([[daemon.idOf(2), NAME]]);
    expect(desktop.isRunning()).toBe(true);
    expect(kinds(controller)).toEqual(["session.started"]);
    expect((await settled(controller.stop())).error).toBeUndefined();
    expect(daemon.containers.size).toBe(0);
    expect(kinds(controller)).toEqual(["session.started", "session.stopped"]);
  });
});

describe("lens-5595 P2-1: after a removal that failed, start() refuses until a Stop confirms removal", () => {
  it("a Stop whose rm exits nonzero: start() refuses with a clear error and never reuses the old container", async () => {
    const daemon = sharedNameDaemon();
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    await desktop.start();
    daemon.failNextRm(NAME);
    expect((await settled(desktop.stop())).error).toMatchObject({ message: expect.stringMatching(/could not confirm removal/) });
    expect(desktop.isRunning()).toBe(true); // the leak is reported, not hidden
    const refused = await settled(desktop.start());
    expect(refused.error).toMatchObject({ message: expect.stringMatching(/removal is unconfirmed.*call stop\(\)/) });
    await expect(desktop.windowTitles()).resolves.toEqual([]); // the refusal changed nothing else
    expect(daemon.runs()).toBe(1);
    // A Stop retries the removal; a start afterwards boots a fresh container.
    expect((await settled(desktop.stop())).error).toBeUndefined();
    expect(daemon.containers.size).toBe(0);
    expect((await settled(desktop.start())).error).toBeUndefined();
    expect([...daemon.containers.keys()]).toEqual([daemon.idOf(2)]);
  });

  it("a late teardown whose rm by id fails: start() refuses, and the next Stop retries that container by id", async () => {
    const daemon = sharedNameDaemon();
    daemon.hold(1);
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    const first = settled(desktop.start());
    await daemon.entered(1);
    const stopping = settled(desktop.stop());
    await passTheBound();
    expect((await stopping).error).toBeUndefined();
    daemon.failNextRm(daemon.idOf(1));
    daemon.release(1);
    const { error } = await first;
    expect(error).toBeInstanceOf(DesktopBootOvertakenError);
    expect(((error as Error).cause as Error).message).toMatch(/could not confirm removal/);
    expect([...daemon.containers.keys()]).toEqual([daemon.idOf(1)]);
    const refused = await settled(desktop.start());
    expect(refused.error).toMatchObject({ message: expect.stringMatching(/could not be removed.*call stop\(\)/) });
    expect(daemon.runs()).toBe(1); // no run that would conflict on the name, or attach to the old container
    const sentBefore = daemon.sent.length;
    expect((await settled(desktop.stop())).error).toBeUndefined();
    expect(daemon.sent.slice(sentBefore)).toEqual(["rm aaaa…"]);
    expect(daemon.containers.size).toBe(0);
    expect((await settled(desktop.start())).error).toBeUndefined();
    expect(desktop.isRunning()).toBe(true);
  });

  it("a Stop that cannot remove the stranded container says so and keeps start() refused", async () => {
    const daemon = sharedNameDaemon();
    daemon.hold(1);
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    const first = settled(desktop.start());
    await daemon.entered(1);
    const stopping = settled(desktop.stop());
    await passTheBound();
    await stopping;
    daemon.failNextRm(daemon.idOf(1), 2);
    daemon.release(1);
    await first;
    expect((await settled(desktop.stop())).error).toMatchObject({ message: expect.stringMatching(/could not confirm removal/) });
    expect((await settled(desktop.start())).error).toMatchObject({ message: expect.stringMatching(/could not be removed.*call stop\(\)/) });
    expect(daemon.runs()).toBe(1);
    expect((await settled(desktop.stop())).error).toBeUndefined();
    expect(daemon.containers.size).toBe(0);
  });
});

describe("lens-5593 P3: a newer boot that fails does not adopt the late boot's desktop", () => {
  it("a hung boot that settles after the newer session's boot failed is stopped, not left running", async () => {
    const desktop = new RecordingDesktop();
    const entered = deferred();
    const hang = deferred();
    const boot = desktop.start.bind(desktop);
    let starts = 0;
    desktop.start = async () => {
      const n = ++starts;
      if (n === 1) { entered.resolve(); await hang.promise; }
      if (n === 2) throw new Error("the newer boot failed");
      await boot();
    };
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const first = settled(controller.start());
    await entered.promise;
    await controller.stop();
    const newer = settled(controller.start());
    await passTheBound();
    expect((await newer).error).toMatchObject({ message: "the newer boot failed" });
    hang.resolve(); // the first boot finally brings the desktop up; no boot of this session holds it
    expect((await first).error).toBeInstanceOf(DesktopBootOvertakenError);
    expect(desktop.isRunning()).toBe(false);
    expect(kinds(controller)).toEqual([]);
  });
});

describe("r7 self-review: an abandoned boot past docker run, and removals that do not answer cleanly", () => {
  it("a boot abandoned in its readiness probe never adopts the newer container its probe reached (tests-1, tests-2)", async () => {
    const daemon = sharedNameDaemon();
    daemon.faultExec(1, "hold");
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    const first = settled(desktop.start());
    await daemon.execEntered(1); // run#1 returned aaaa; its first probe is in flight
    const stopping = settled(desktop.stop());
    await passTheBound();
    expect((await stopping).error).toBeUndefined();
    expect(daemon.containers.size).toBe(0); // the bounded Stop's removal by name took aaaa
    expect((await settled(desktop.start())).error).toBeUndefined();
    expect([...daemon.containers]).toEqual([[daemon.idOf(2), NAME]]);
    const sentBefore = daemon.sent.length;
    daemon.releaseExec(1); // the old probe answers ready, from the newer container that now holds the name
    const { error } = await first;
    expect(error).toBeInstanceOf(DesktopBootOvertakenError);
    expect((error as Error).cause).toBeUndefined(); // its own container was already gone: "No such container" confirms
    expect(daemon.sent.slice(sentBefore)).toEqual(["rm aaaa…"]);
    expect([...daemon.containers]).toEqual([[daemon.idOf(2), NAME]]);
    expect(desktop.isRunning()).toBe(true);
    expect((await settled(desktop.start())).error).toBeUndefined();
    expect(daemon.runs()).toBe(2);
  });

  it("a boot abandoned while it waits between probes sends no further probe (tests-1)", async () => {
    const daemon = sharedNameDaemon();
    daemon.faultExec(1, "not-ready");
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME, readyPollMs: OVERTAKEN_BOOT_WAIT_MS * 2, startTimeoutMs: OVERTAKEN_BOOT_WAIT_MS * 10 });
    const first = settled(desktop.start());
    await flush();
    expect(daemon.sent).toEqual(["run#1", `exec ${NAME}`]);
    const stopping = settled(desktop.stop());
    await passTheBound();
    expect((await stopping).error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(OVERTAKEN_BOOT_WAIT_MS * 2);
    await flush();
    expect((await first).error).toBeInstanceOf(DesktopBootOvertakenError);
    expect(daemon.sent).toEqual(["run#1", `exec ${NAME}`, `rm ${NAME}`, "rm aaaa…"]);
  });

  it("a newer boot in flight keeps its own promise when the abandoned one settles: a Stop still waits for it (tests-3)", async () => {
    const daemon = sharedNameDaemon({ uniqueNames: false });
    daemon.hold(1);
    daemon.hold(2);
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    const first = settled(desktop.start());
    await daemon.entered(1);
    const stopping = settled(desktop.stop());
    await passTheBound();
    await stopping;
    const newer = settled(desktop.start());
    await daemon.entered(2);
    daemon.release(1);
    expect((await first).error).toBeInstanceOf(DesktopBootOvertakenError);
    const joined = settled(desktop.start()); // joins the newer boot; no third run
    const sentBefore = daemon.sent.length;
    const stoppingAgain = settled(desktop.stop());
    await flush();
    expect(daemon.sent.slice(sentBefore)).toEqual([]); // the Stop waits for the newer boot rather than returning early
    daemon.release(2);
    expect((await newer).error).toBeUndefined();
    expect((await joined).error).toBeUndefined();
    expect((await stoppingAgain).error).toBeUndefined();
    expect(daemon.sent.slice(sentBefore)).toEqual([`exec ${NAME}`, `rm ${NAME}`]);
    expect(daemon.runs()).toBe(2);
    expect(desktop.isRunning()).toBe(false);
    expect(daemon.containers.size).toBe(0);
  });

  it("an abandoned boot whose rm by id cannot even be spawned strands the id, and the next Stop retries it (destroyed-1)", async () => {
    const daemon = sharedNameDaemon();
    daemon.hold(1);
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    const first = settled(desktop.start());
    await daemon.entered(1);
    const stopping = settled(desktop.stop());
    await passTheBound();
    await stopping;
    daemon.faultRm(daemon.idOf(1), "throw");
    daemon.release(1);
    const { error } = await first;
    expect(error).toBeInstanceOf(DesktopBootOvertakenError);
    expect(((error as Error).cause as Error).message).toMatch(/could not confirm removal of the abandoned/);
    expect((await settled(desktop.start())).error).toMatchObject({ message: expect.stringMatching(/could not be removed/) });
    expect((await settled(desktop.stop())).error).toBeUndefined();
    expect(daemon.containers.size).toBe(0);
    expect((await settled(desktop.start())).error).toBeUndefined();
  });

  it.each(["held", "abandoned"] as const)("a docker run killed at its timeout after creating the container (%s boot) is cleaned up by name (races-2, destroyed-3)", async (mode) => {
    const daemon = sharedNameDaemon();
    daemon.hold(1);
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    const first = settled(desktop.start());
    await daemon.entered(1);
    if (mode === "abandoned") {
      const stopping = settled(desktop.stop());
      await passTheBound();
      expect((await stopping).error).toBeUndefined();
    }
    daemon.release(1, "timeout-after-create");
    const { error } = await first;
    if (mode === "abandoned") expect(error).toBeInstanceOf(DesktopBootOvertakenError);
    else expect(error).toMatchObject({ message: expect.stringMatching(/could not start the desktop container/) });
    expect([...daemon.containers.keys()]).toEqual([daemon.idOf(1)]); // left under the name, with no id to prove it
    const refused = await settled(desktop.start());
    expect(refused.error).toMatchObject({ message: expect.stringMatching(/ended without an answer.*call stop\(\)/) });
    expect(daemon.runs()).toBe(1);
    expect((await settled(desktop.stop())).error).toBeUndefined();
    expect(daemon.containers.size).toBe(0);
    expect((await settled(desktop.start())).error).toBeUndefined();
    expect(desktop.isRunning()).toBe(true);
  });

  it("a Stop whose rm timed out after the daemon removed the container is confirmed on retry, not wedged (destroyed-2)", async () => {
    const daemon = sharedNameDaemon();
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    await desktop.start();
    daemon.faultRm(NAME, "timeout-after-remove");
    expect((await settled(desktop.stop())).error).toMatchObject({ message: expect.stringMatching(/could not confirm removal/) });
    expect(daemon.containers.size).toBe(0);
    // The retry finds no container by name, and confirms by the id its docker run returned.
    const sentBefore = daemon.sent.length;
    expect((await settled(desktop.stop())).error).toBeUndefined();
    expect(daemon.sent.slice(sentBefore)).toEqual([`rm ${NAME}`, "rm aaaa…"]);
    expect(desktop.isRunning()).toBe(false);
    expect((await settled(desktop.start())).error).toBeUndefined();
  });

  it("an action timeout's confirmed cleanup also clears a failed Stop's refusal (races-1)", async () => {
    const daemon = sharedNameDaemon();
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    await desktop.start(); // exec 1 is the ready probe
    daemon.failNextRm(NAME);
    expect((await settled(desktop.stop())).error).toMatchObject({ message: expect.stringMatching(/could not confirm removal/) });
    expect((await settled(desktop.start())).error).toMatchObject({ message: expect.stringMatching(/removal is unconfirmed; call stop\(\)/) });
    daemon.faultExec(2, "timeout");
    expect((await settled(desktop.windowTitles())).error).toMatchObject({ message: expect.stringMatching(/timed out; the container is removed/) });
    expect(daemon.containers.size).toBe(0);
    expect((await settled(desktop.start())).error).toMatchObject({ message: expect.stringMatching(/blocked after an action timed out; call stop\(\)/) });
    expect((await settled(desktop.stop())).error).toBeUndefined();
    expect((await settled(desktop.start())).error).toBeUndefined(); // no second Stop needed
    expect(desktop.isRunning()).toBe(true);
  });
});

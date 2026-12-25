/**
 * r8 overlapping Stops (lens-5910 P2-a, P3-a). One DockerDesktop keeps ONE container name for its life, so a
 * Stop's `docker rm --force <name>` that is still in flight when a newer session boots would remove the newer
 * session's container. Stops therefore run one at a time, and a start waits for the Stops in flight when it is
 * called. Fakes only: a daemon with one name space whose `rm` commands can be held until the test releases them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DesktopBootOvertakenError, OVERTAKEN_BOOT_WAIT_MS } from "./boot-overtaken.js";
import type { CommandResult } from "./command-runner.js";
import { ComputerUseController } from "./controller.js";
import { DockerDesktop } from "./docker-desktop.js";
import { isAppLookup } from "./test-desktop.test-support.js";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const settled = <T>(promise: Promise<T>) => promise.then((value) => ({ value, error: undefined as unknown }), (error: unknown) => ({ value: undefined, error }));
const macrotask = () => new Promise((resolve) => setImmediate(resolve));
const flush = async () => { for (let i = 0; i < 10; i += 1) await macrotask(); };
const ok: CommandResult = { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false };
const NAME = "r8";

/**
 * A container daemon with one name space. A create whose name is taken answers a Conflict, as Docker does; that does
 * not stop a stale removal by name from reaching a newer container. Run n creates the container whose id is 64 times the
 * n-th letter. `holdRm(k)` holds the k-th `rm` until `releaseRm(k)`; it acts on the daemon only when released.
 * `holdRun(n)` holds run n until `releaseRun(n, outcome)`. Every command is logged in `sent` when it is sent.
 */
/** "timeout": killed with no answer, nothing created. "timeout-after-create": the daemon created it, then the CLI was killed. */
type RunOutcome = "create" | "timeout" | "timeout-after-create";
/** "reject": the runner throws, so the command's termination is unconfirmed. "exit": it exits 1. */
type ExecOutcome = "ok" | "timeout" | "reject" | "exit";

function daemonWithHeldRemovals() {
  const containers = new Map<string, string>(); // id -> name
  const sent: string[] = [];
  const heldRms = new Map<number, { entered: ReturnType<typeof deferred>; release: ReturnType<typeof deferred> }>();
  const heldRuns = new Map<number, { entered: ReturnType<typeof deferred>; release: ReturnType<typeof deferred<RunOutcome>> }>();
  const heldExecs = new Map<number, { entered: ReturnType<typeof deferred>; release: ReturnType<typeof deferred<ExecOutcome>> }>();
  let execs = 0;
  const earlyRuns = new Set<number>();
  const failRms = new Set<number>();
  const loseRms = new Set<number>();
  let runs = 0;
  let rms = 0;
  const idOf = (n: number) => String.fromCharCode(96 + n).repeat(64);
  const short = (target: string) => (target.length === 64 ? `${target.slice(0, 4)}…` : target);
  const runner = async (argv: readonly string[]): Promise<CommandResult> => {
    const command = argv[1];
    if (command === "run") {
      const n = ++runs;
      sent.push(`run#${n}`);
      const hold = heldRuns.get(n);
      if (hold !== undefined) {
        if (earlyRuns.has(n)) containers.set(idOf(n), argv[argv.indexOf("--name") + 1]!);
        hold.entered.resolve();
        const outcome = await hold.release.promise;
        if (earlyRuns.has(n) && outcome === "create") return { ...ok, stdout: new TextEncoder().encode(`${idOf(n)}\n`) };
        if (outcome === "timeout") return { code: null, stdout: new Uint8Array(), stderr: "", timedOut: true };
        if (outcome === "timeout-after-create") {
          containers.set(idOf(n), argv[argv.indexOf("--name") + 1]!);
          return { code: null, stdout: new Uint8Array(), stderr: "", timedOut: true };
        }
      }
      const name = argv[argv.indexOf("--name") + 1]!;
      if ([...containers.values()].includes(name)) {
        return { ...ok, code: 125, stderr: `docker: Error response from daemon: Conflict. The container name "/${name}" is already in use.` };
      }
      containers.set(idOf(n), name);
      return { ...ok, stdout: new TextEncoder().encode(`${idOf(n)}\n`) };
    }
    if (command === "rm") {
      const k = ++rms;
      const target = argv.at(-1)!;
      sent.push(`rm#${k} ${short(target)}`);
      const hold = heldRms.get(k);
      if (hold !== undefined) {
        hold.entered.resolve();
        await hold.release.promise;
      } else {
        await macrotask();
      }
      if (loseRms.has(k)) { // the daemon removes it, the CLI is killed before it answers
        for (const [id, name] of containers) if (id === target || name === target) containers.delete(id);
        return { code: null, stdout: new Uint8Array(), stderr: "", timedOut: true };
      }
      if (failRms.has(k)) return { ...ok, code: 1, stderr: "Error response from daemon: cannot remove container: device or resource busy" };
      for (const [id, name] of containers) {
        if (id === target || name === target) {
          containers.delete(id);
          return ok;
        }
      }
      return { ...ok, code: 1, stderr: `Error response from daemon: No such container: ${target}` };
    }
    if (command === "exec") {
      if (isAppLookup(argv)) return ok; // the start's look for the apps' programs
      const target = argv[2]!;
      const k = ++execs;
      sent.push(`exec ${short(target)}`);
      const hold = heldExecs.get(k);
      if (hold !== undefined) {
        hold.entered.resolve();
        const outcome = await hold.release.promise;
        if (outcome === "timeout") return { code: null, stdout: new Uint8Array(), stderr: "", timedOut: true };
        if (outcome === "reject") throw new Error("the runner could not be reached");
        if (outcome === "exit") return { ...ok, code: 1, stderr: "xdotool failed" };
      }
      const there = [...containers].some(([id, name]) => id === target || name === target);
      return there ? ok : { ...ok, code: 1, stderr: `Error response from daemon: No such container: ${target}` };
    }
    return ok; // logs
  };
  return {
    runner,
    containers,
    sent,
    idOf,
    holdRm(k: number) { heldRms.set(k, { entered: deferred(), release: deferred() }); },
    rmEntered: (k: number) => heldRms.get(k)!.entered.promise,
    releaseRm: (k: number) => heldRms.get(k)!.release.resolve(),
    failRm(k: number) { failRms.add(k); },
    /** The k-th `rm` acts on the daemon but its answer is lost (the CLI times out). */
    loseRm(k: number) { loseRms.add(k); },
    /** Holds run n until `releaseRun`. `createdEarly`: the daemon creates the container as the run is sent, the answer comes at release. */
    holdRun(n: number, options: { readonly createdEarly?: boolean } = {}) {
      heldRuns.set(n, { entered: deferred(), release: deferred<RunOutcome>() });
      if (options.createdEarly === true) earlyRuns.add(n);
    },
    runEntered: (n: number) => heldRuns.get(n)!.entered.promise,
    releaseRun: (n: number, outcome: RunOutcome = "create") => heldRuns.get(n)!.release.resolve(outcome),
    /** Holds exec k (counted from 1, readiness probes included) until `releaseExec(k, outcome)`. */
    holdExec(k: number) { heldExecs.set(k, { entered: deferred(), release: deferred<ExecOutcome>() }); },
    execEntered: (k: number) => heldExecs.get(k)!.entered.promise,
    releaseExec: (k: number, outcome: ExecOutcome = "ok") => heldExecs.get(k)!.release.resolve(outcome),
    runs: () => runs,
    removalsSent: () => sent.filter((line) => line.startsWith("rm#"))
  };
}

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => { vi.useRealTimers(); });

describe("lens-5910 P2-a: two overlapping Stops, then a start, never remove the newer session's container", () => {
  /** A running desktop (container aaaa…) and two Stops started together, the first one's rm held. */
  async function twoStopsOverARunningDesktop() {
    const daemon = daemonWithHeldRemovals();
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    await desktop.start();
    expect([...daemon.containers]).toEqual([[daemon.idOf(1), NAME]]);
    daemon.holdRm(1);
    daemon.holdRm(2); // only acts if a second removal is ever sent
    const one = settled(desktop.stop());
    let twoDone = false;
    const two = settled(desktop.stop()).then((outcome) => { twoDone = true; return outcome; });
    await daemon.rmEntered(1);
    await flush();
    expect(twoDone).toBe(false); // the second Stop returns only after the first one's removal settled
    expect(daemon.removalsSent()).toEqual([`rm#1 ${NAME}`]);
    return { daemon, desktop, one, two };
  }

  /** The newer session is up in container bbbb…, the only container, and drivable through the desktop. */
  async function expectTheNewerSessionIntact(daemon: ReturnType<typeof daemonWithHeldRemovals>, desktop: DockerDesktop) {
    await flush();
    expect([...daemon.containers]).toEqual([[daemon.idOf(2), NAME]]);
    expect(desktop.isRunning()).toBe(true);
    const sentBefore = daemon.sent.length;
    await expect(desktop.windowTitles()).resolves.toEqual([]);
    expect(daemon.sent.slice(sentBefore)).toEqual([`exec ${NAME}`]);
    // Nothing was removed after the newer run was sent.
    expect(daemon.sent.slice(daemon.sent.indexOf("run#2")).filter((line) => line.startsWith("rm#"))).toEqual([]);
    // Its own Stop still removes it, by name, and confirms.
    expect((await settled(desktop.stop())).error).toBeUndefined();
    expect(daemon.containers.size).toBe(0);
    expect(desktop.isRunning()).toBe(false);
  }

  it("the second Stop sends no removal of its own while the first one's is in flight", async () => {
    const { daemon, one, two } = await twoStopsOverARunningDesktop();
    expect(daemon.removalsSent()).toEqual([`rm#1 ${NAME}`]);
    daemon.releaseRm(1);
    expect((await one).error).toBeUndefined();
    expect((await two).error).toBeUndefined();
    expect(daemon.removalsSent()).toEqual([`rm#1 ${NAME}`]); // the first Stop confirmed removal; nothing left to remove
    daemon.releaseRm(2);
  });

  it("the first Stop resolves, a start begins, the second Stop resolves late: the newer container survives", async () => {
    const { daemon, desktop, one, two } = await twoStopsOverARunningDesktop();
    daemon.releaseRm(1);
    expect((await one).error).toBeUndefined();
    const newer = settled(desktop.start());
    await flush();
    // Before the fix the second Stop's rm#2 was in flight here and removed bbbb on release. With Stops queued it never
    // sends one; rm#2 is then the newer session's own Stop below, released in advance.
    daemon.releaseRm(2);
    expect((await two).error).toBeUndefined();
    expect((await newer).error).toBeUndefined();
    expect(daemon.runs()).toBe(2);
    await expectTheNewerSessionIntact(daemon, desktop);
  });

  it("the second Stop resolves first: a start waits for the first Stop, and the newer container survives", async () => {
    const { daemon, desktop, one, two } = await twoStopsOverARunningDesktop();
    daemon.releaseRm(2); // answered first, before the fix (see the test above); now pre-releases the newer session's Stop
    await flush();
    const newer = settled(desktop.start());
    await flush();
    expect(daemon.runs()).toBe(1); // no newer run while a Stop's removal by name is in flight
    daemon.releaseRm(1);
    expect((await one).error).toBeUndefined();
    expect((await two).error).toBeUndefined();
    expect((await newer).error).toBeUndefined();
    expect(daemon.runs()).toBe(2);
    await expectTheNewerSessionIntact(daemon, desktop);
  });

  it("through the controller: two Stops, a start, and the late removal leave the newer session running", async () => {
    const daemon = daemonWithHeldRemovals();
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    await controller.start();
    daemon.holdRm(1);
    daemon.holdRm(2);
    const one = settled(controller.stop());
    const two = settled(desktop.stop()); // a second Stop straight on the desktop, as a teardown path may send
    await daemon.rmEntered(1);
    await flush();
    daemon.releaseRm(1);
    expect((await one).error).toBeUndefined();
    const newer = settled(controller.start());
    await flush();
    daemon.releaseRm(2);
    expect((await two).error).toBeUndefined();
    expect((await newer).error).toBeUndefined();
    await flush();
    expect([...daemon.containers]).toEqual([[daemon.idOf(2), NAME]]);
    expect(desktop.isRunning()).toBe(true);
    expect((await settled(controller.stop())).error).toBeUndefined();
    expect(daemon.containers.size).toBe(0);
  });
});

describe("lens-5910 P2-a: a start never races a Stop in flight", () => {
  it("a start during a Stop of the running desktop waits for it, then boots a fresh container", async () => {
    const daemon = daemonWithHeldRemovals();
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    await desktop.start();
    daemon.holdRm(1);
    const stopping = settled(desktop.stop());
    await daemon.rmEntered(1);
    let started = false;
    const newer = settled(desktop.start()).then((outcome) => { started = true; return outcome; });
    await flush();
    expect(started).toBe(false); // it does not report the desktop that is being removed as started
    expect(daemon.runs()).toBe(1);
    daemon.releaseRm(1);
    expect((await stopping).error).toBeUndefined();
    expect((await newer).error).toBeUndefined();
    expect(daemon.runs()).toBe(2);
    expect([...daemon.containers]).toEqual([[daemon.idOf(2), NAME]]);
    expect(desktop.isRunning()).toBe(true);
  });

  it("a Stop that fails is retried by the Stop queued behind it, which sends its own removal and confirms", async () => {
    const daemon = daemonWithHeldRemovals();
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    await desktop.start();
    daemon.holdRm(1);
    daemon.failRm(1);
    const one = settled(desktop.stop());
    const two = settled(desktop.stop());
    await daemon.rmEntered(1);
    await flush();
    expect(daemon.removalsSent()).toEqual([`rm#1 ${NAME}`]);
    daemon.releaseRm(1);
    expect((await one).error).toMatchObject({ message: expect.stringMatching(/could not confirm removal/) });
    expect((await two).error).toBeUndefined();
    expect(daemon.removalsSent()).toEqual([`rm#1 ${NAME}`, `rm#2 ${NAME}`]);
    expect(daemon.containers.size).toBe(0);
    expect((await settled(desktop.start())).error).toBeUndefined();
    expect(desktop.isRunning()).toBe(true);
  });

  it("stop, start, stop in that order ends stopped, with every container removed", async () => {
    const daemon = daemonWithHeldRemovals();
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    await desktop.start();
    daemon.holdRm(1);
    const one = settled(desktop.stop());
    await daemon.rmEntered(1);
    const newer = settled(desktop.start());
    const two = settled(desktop.stop());
    await flush();
    daemon.releaseRm(1);
    expect((await one).error).toBeUndefined();
    await flush();
    // The start runs between the two Stops, in call order: it boots bbbb, and the later Stop removes it.
    expect((await newer).error).toBeUndefined();
    expect((await two).error).toBeUndefined();
    expect(daemon.sent).toEqual(["run#1", `exec ${NAME}`, `rm#1 ${NAME}`, "run#2", `exec ${NAME}`, `rm#2 ${NAME}`]);
    expect(desktop.isRunning()).toBe(false);
    expect(daemon.containers.size).toBe(0);
  });
});

describe("lens-5910 P3-a: an abandoned run's lost answer does not outlive the Stop that removes by name", () => {
  it("a Stop of the newer session clears it: the next start needs no extra Stop", async () => {
    const daemon = daemonWithHeldRemovals();
    daemon.holdRun(1);
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    const first = settled(desktop.start());
    await daemon.runEntered(1);
    const stopping = settled(desktop.stop());
    await vi.advanceTimersByTimeAsync(OVERTAKEN_BOOT_WAIT_MS);
    await flush();
    expect((await stopping).error).toBeUndefined();
    expect((await settled(desktop.start())).error).toBeUndefined(); // the newer session, bbbb…
    daemon.releaseRun(1, "timeout"); // the abandoned run is killed at its timeout, with no answer
    expect((await first).error).toBeInstanceOf(DesktopBootOvertakenError);
    expect(desktop.isRunning()).toBe(true);
    expect((await settled(desktop.stop())).error).toBeUndefined(); // removes bbbb… by name: the name is empty now
    expect(daemon.containers.size).toBe(0);
    expect((await settled(desktop.start())).error).toBeUndefined();
    expect(desktop.isRunning()).toBe(true);
  });
});

describe("r8 self-review races-1: an exec of an ended session that times out late never touches the newer session", () => {
  it("a screenshot held across stop() and a new start() times out: the newer container survives and stays drivable", async () => {
    const daemon = daemonWithHeldRemovals();
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    await desktop.start(); // exec 1 is the ready probe
    daemon.holdExec(2);
    const shot = settled(desktop.screenshot());
    await daemon.execEntered(2);
    expect((await settled(desktop.stop())).error).toBeUndefined();
    expect((await settled(desktop.start())).error).toBeUndefined();
    expect([...daemon.containers]).toEqual([[daemon.idOf(2), NAME]]);
    const sentBefore = daemon.sent.length;
    daemon.releaseExec(2, "timeout");
    expect((await shot).error).toMatchObject({ message: expect.stringMatching(/timed out after its session was stopped/) });
    await flush();
    expect(daemon.sent.slice(sentBefore)).toEqual([]); // no removal by name
    expect([...daemon.containers]).toEqual([[daemon.idOf(2), NAME]]);
    expect(desktop.isRunning()).toBe(true);
    await expect(desktop.windowTitles()).resolves.toEqual([]);
    expect((await settled(desktop.stop())).error).toBeUndefined();
    expect(daemon.containers.size).toBe(0);
    expect((await settled(desktop.start())).error).toBeUndefined();
  });

  it("the late timeout lands while the newer boot is in flight: the newer boot comes up and nothing is left blocked", async () => {
    const daemon = daemonWithHeldRemovals();
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    await desktop.start();
    daemon.holdExec(2);
    const shot = settled(desktop.screenshot());
    await daemon.execEntered(2);
    expect((await settled(desktop.stop())).error).toBeUndefined();
    daemon.holdRun(2);
    const newer = settled(desktop.start());
    await daemon.runEntered(2);
    daemon.releaseExec(2, "timeout");
    expect((await shot).error).toMatchObject({ message: expect.stringMatching(/timed out after its session was stopped/) });
    daemon.releaseRun(2);
    expect((await newer).error).toBeUndefined();
    await flush();
    expect(daemon.removalsSent()).toEqual([`rm#1 ${NAME}`]);
    expect([...daemon.containers]).toEqual([[daemon.idOf(2), NAME]]);
    expect(desktop.isRunning()).toBe(true);
    // Its Stop really removes it (no timeout cleanup took its place), and a start then boots a third container.
    expect((await settled(desktop.stop())).error).toBeUndefined();
    expect(daemon.containers.size).toBe(0);
    expect(desktop.isRunning()).toBe(false);
    expect((await settled(desktop.start())).error).toBeUndefined();
    expect(daemon.runs()).toBe(3);
  });

  it("an exec of the current session that times out still stops the desktop and blocks start() until a Stop", async () => {
    const daemon = daemonWithHeldRemovals();
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    await desktop.start();
    daemon.holdExec(2);
    const shot = settled(desktop.screenshot());
    await daemon.execEntered(2);
    daemon.releaseExec(2, "timeout");
    expect((await shot).error).toMatchObject({ message: expect.stringMatching(/timed out; the container is removed/) });
    expect(daemon.containers.size).toBe(0);
    expect(desktop.isRunning()).toBe(false);
    expect((await settled(desktop.start())).error).toMatchObject({ message: expect.stringMatching(/blocked after an action timed out/) });
    expect((await settled(desktop.stop())).error).toBeUndefined();
    expect((await settled(desktop.start())).error).toBeUndefined();
  });
});

describe("r8 self-review state-1: a lost run's container after an action timeout's removal is removed by the next Stop", () => {
  it("the Stop that ends the timeout cleanup also removes by name, so start() is not wedged on a name conflict", async () => {
    const daemon = daemonWithHeldRemovals();
    daemon.holdRun(1);
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    const first = settled(desktop.start());
    await daemon.runEntered(1);
    const stopping = settled(desktop.stop());
    await vi.advanceTimersByTimeAsync(OVERTAKEN_BOOT_WAIT_MS);
    await flush();
    expect((await stopping).error).toBeUndefined();
    expect((await settled(desktop.start())).error).toBeUndefined(); // bbbb; exec 1 is its ready probe
    daemon.holdExec(2);
    const titles = settled(desktop.windowTitles());
    await daemon.execEntered(2);
    daemon.releaseExec(2, "timeout"); // the action timeout removes bbbb by name
    expect((await titles).error).toMatchObject({ message: expect.stringMatching(/timed out; the container is removed/) });
    expect(daemon.containers.size).toBe(0);
    daemon.releaseRun(1, "timeout-after-create"); // then the abandoned run's container lands under the name, with no id
    expect((await first).error).toBeInstanceOf(DesktopBootOvertakenError);
    expect([...daemon.containers.keys()]).toEqual([daemon.idOf(1)]);
    const sentBefore = daemon.sent.length;
    expect((await settled(desktop.stop())).error).toBeUndefined();
    expect(daemon.sent.slice(sentBefore).filter((line) => line.startsWith("rm#"))).toHaveLength(1);
    expect(daemon.containers.size).toBe(0);
    expect((await settled(desktop.start())).error).toBeUndefined();
    expect(desktop.isRunning()).toBe(true);
  });
});

describe("r8 lens P3-1: a failed Stop does not lose the lost run that the next Stop must remove by name", () => {
  it("two abandoned boots, a timeout cleanup and a failing by-id removal: the Stop that fails, then the one that succeeds, leave start() able to boot fresh", async () => {
    const daemon = daemonWithHeldRemovals();
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    daemon.holdRun(1);
    const bootA = settled(desktop.start());
    await daemon.runEntered(1);
    const stopOne = settled(desktop.stop()); // abandons boot A (rm#1 by name, nothing there)
    await vi.advanceTimersByTimeAsync(OVERTAKEN_BOOT_WAIT_MS);
    await flush();
    expect((await stopOne).error).toBeUndefined();
    expect(daemon.removalsSent()).toEqual([`rm#1 ${NAME}`]);
    daemon.holdRun(2);
    const bootC = settled(desktop.start());
    await daemon.runEntered(2);
    const stopTwo = settled(desktop.stop()); // abandons boot C (rm#2 by name)
    await vi.advanceTimersByTimeAsync(OVERTAKEN_BOOT_WAIT_MS);
    await flush();
    expect((await stopTwo).error).toBeUndefined();
    expect(daemon.removalsSent()).toEqual([`rm#1 ${NAME}`, `rm#2 ${NAME}`]);
    expect((await settled(desktop.start())).error).toBeUndefined(); // run#3: the session B, container cccc... exec 1 is its probe
    daemon.holdExec(2);
    const titles = settled(desktop.windowTitles());
    await daemon.execEntered(2);
    daemon.releaseExec(2, "timeout"); // the action timeout removes B by name (rm#3) and keeps the timeout cleanup set
    expect((await titles).error).toMatchObject({ message: expect.stringMatching(/timed out; the container is removed/) });
    expect(daemon.containers.size).toBe(0);
    daemon.loseRm(4); // boot C's by-id removal acts, but its answer is lost: stranded
    daemon.releaseRun(2, "create");
    expect((await bootC).error).toBeInstanceOf(DesktopBootOvertakenError);
    expect(daemon.containers.size).toBe(0);
    daemon.releaseRun(1, "timeout-after-create"); // boot A's container lands under the name, with no id: a lost run
    expect((await bootA).error).toBeInstanceOf(DesktopBootOvertakenError);
    expect([...daemon.containers.keys()]).toEqual([daemon.idOf(1)]);
    daemon.failRm(5); // the first Stop's by-id retry of the stranded container fails
    expect((await settled(desktop.stop())).error).toMatchObject({ message: expect.stringMatching(/could not confirm removal/) });
    expect(daemon.removalsSent()).toEqual([`rm#1 ${NAME}`, `rm#2 ${NAME}`, `rm#3 ${NAME}`, "rm#4 bbbb…", "rm#5 bbbb…"]); // the failed Stop retried only the stranded id, never the name
    const runsAtFailure = daemon.runs();
    expect((await settled(desktop.start())).error).toMatchObject({ message: expect.stringMatching(/blocked after an action timed out/) }); // refused between the failed Stop and its retry
    expect(daemon.runs()).toBe(runsAtFailure);
    expect(daemon.removalsSent()).toHaveLength(5);
    expect([...daemon.containers.keys()]).toEqual([daemon.idOf(1)]); // the lost run's container is still there
    expect((await settled(desktop.stop())).error).toBeUndefined(); // the retry succeeds and removes it by name too
    expect(daemon.removalsSent()).toEqual([`rm#1 ${NAME}`, `rm#2 ${NAME}`, `rm#3 ${NAME}`, "rm#4 bbbb…", "rm#5 bbbb…", "rm#6 bbbb…", `rm#7 ${NAME}`]); // the retry: stranded id again, then the name
    expect(daemon.containers.size).toBe(0);
    const runsBefore = daemon.runs();
    expect((await settled(desktop.start())).error).toBeUndefined(); // not a name Conflict
    expect(daemon.runs()).toBe(runsBefore + 1);
    expect(desktop.isRunning()).toBe(true);
    expect([...daemon.containers.keys()]).toHaveLength(1);
    await expect(desktop.windowTitles()).resolves.toEqual([]);
  });
});

describe("r8 lens P3-2: an input exec in flight across a confirmed Stop never marks the newer session", () => {
  async function stopAcrossAnInputExec(outcome: "reject" | "exit") {
    const daemon = daemonWithHeldRemovals();
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    await desktop.start(); // exec 1 is the probe
    daemon.holdExec(2);
    const typing = settled(desktop.perform({ type: "type", text: "hi" }));
    await daemon.execEntered(2);
    let stopped = false;
    const stopping = settled(desktop.stop()).then((result) => { stopped = true; return result; });
    await flush();
    expect(stopped).toBe(false); // InputGate.close() waits for the admitted input scope, exec included
    expect(daemon.removalsSent()).toEqual([]); // and nothing is removed before the scope has settled
    daemon.releaseExec(2, outcome); // its callbacks run now, before the Stop's removal
    expect((await typing).error).toBeDefined();
    expect((await stopping).error).toBeUndefined();
    return { daemon, desktop };
  }

  for (const outcome of ["reject", "exit"] as const) {
    it(`the ${outcome === "reject" ? "unconfirmed" : "exited"} callback runs before the Stop returns, and the newer session accepts input`, async () => {
      const { daemon, desktop } = await stopAcrossAnInputExec(outcome);
      expect((await settled(desktop.start())).error).toBeUndefined();
      expect([...daemon.containers.keys()]).toEqual([daemon.idOf(2)]);
      expect((await settled(desktop.perform({ type: "type", text: "ok" }))).error).toBeUndefined(); // no "input stays blocked"
      expect((await settled(desktop.stop())).error).toBeUndefined();
    });
  }

  it("an input exec admitted after Stop began is refused, so it cannot reach a callback later", async () => {
    const daemon = daemonWithHeldRemovals();
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    await desktop.start();
    daemon.holdRm(1);
    const stopping = settled(desktop.stop());
    await daemon.rmEntered(1);
    const execsBefore = daemon.sent.filter((line) => line.startsWith("exec")).length;
    expect((await settled(desktop.perform({ type: "type", text: "late" }))).error).toMatchObject({ message: "the desktop is stopping; no input is admitted" });
    expect(daemon.sent.filter((line) => line.startsWith("exec"))).toHaveLength(execsBefore); // nothing was sent for "late"
    daemon.releaseRm(1);
    expect((await stopping).error).toBeUndefined();
  });
});

describe("r8 lens P3-4 and P3-6: a start queued behind a Stop that fails", () => {
  it("a stranded container: the Stop fails, the queued start refuses without a boot, a later Stop and start succeed", async () => {
    const daemon = daemonWithHeldRemovals();
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    daemon.holdRun(1);
    const boot = settled(desktop.start());
    await daemon.runEntered(1);
    const abandoning = settled(desktop.stop()); // rm#1 by name: nothing there
    await vi.advanceTimersByTimeAsync(OVERTAKEN_BOOT_WAIT_MS);
    await flush();
    expect((await abandoning).error).toBeUndefined();
    daemon.failRm(2); // the abandoned boot's by-id removal fails: stranded
    daemon.releaseRun(1, "create");
    expect((await boot).error).toBeInstanceOf(DesktopBootOvertakenError);
    expect([...daemon.containers.keys()]).toEqual([daemon.idOf(1)]);
    daemon.failRm(3); // the Stop's retry fails too
    const failing = settled(desktop.stop());
    const queued = settled(desktop.start());
    expect((await failing).error).toMatchObject({ message: expect.stringMatching(/could not confirm removal/) });
    expect((await queued).error).toMatchObject({ message: expect.stringMatching(/could not be removed/) });
    expect(daemon.runs()).toBe(1); // no boot, and no "started"
    expect(desktop.isRunning()).toBe(false);
    expect((await settled(desktop.stop())).error).toBeUndefined();
    expect(daemon.containers.size).toBe(0);
    expect((await settled(desktop.start())).error).toBeUndefined();
    expect(daemon.runs()).toBe(2);
    expect(desktop.isRunning()).toBe(true);
  });

  it("a running desktop whose removal fails: the queued start refuses (it is not reported as started), a later Stop and start succeed", async () => {
    const daemon = daemonWithHeldRemovals();
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    await desktop.start();
    daemon.failRm(1);
    const failing = settled(desktop.stop());
    const queued = settled(desktop.start());
    expect((await failing).error).toMatchObject({ message: expect.stringMatching(/could not confirm removal/) });
    expect((await queued).error).toMatchObject({ message: expect.stringMatching(/removal is unconfirmed/) });
    expect(daemon.runs()).toBe(1);
    expect((await settled(desktop.stop())).error).toBeUndefined();
    expect(daemon.containers.size).toBe(0);
    expect((await settled(desktop.start())).error).toBeUndefined();
    expect(daemon.runs()).toBe(2);
  });

  it("P3-4 at this head: a stranded id beside a running desktop cannot arise, since an abandoned boot that meets the taken name gets no id", async () => {
    // With a real daemon's unique container names, a run that names a taken name never returns an id, so the lens's state (a failed
    // Stop with a stranded id while a session runs, and a start queued behind it resolving with no boot) is unreachable unless the
    // abandoned boot's by-id removal is itself unconfirmed (the next test). Here the abandoned boot ends with nothing stranded.
    const daemon = daemonWithHeldRemovals();
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    daemon.holdRun(1);
    const boot = settled(desktop.start());
    await daemon.runEntered(1);
    const abandoning = settled(desktop.stop());
    await vi.advanceTimersByTimeAsync(OVERTAKEN_BOOT_WAIT_MS);
    await flush();
    expect((await abandoning).error).toBeUndefined();
    expect((await settled(desktop.start())).error).toBeUndefined(); // run#2: bbbb...
    daemon.releaseRun(1, "create"); // the name is taken: a Conflict, no id; the abandoned boot ends with nothing to remove
    expect((await boot).error).toBeInstanceOf(DesktopBootOvertakenError);
    expect(desktop.isRunning()).toBe(true);
    expect([...daemon.containers.keys()]).toEqual([daemon.idOf(2)]);
    expect(daemon.removalsSent()).toEqual([`rm#1 ${NAME}`]); // no by-id removal was needed, so none was sent
    expect((await settled(desktop.start())).error).toBeUndefined(); // the running desktop, truthfully
    expect((await settled(desktop.stop())).error).toBeUndefined();
    expect(daemon.containers.size).toBe(0);
  });

  it("a stranded id beside a running desktop, when the abandoned boot's by-id removal loses its answer: the Stop fails before any by-name removal, the queued start resolves, the next Stop retries by id", async () => {
    // The abandoned boot's container is created BEFORE the Stop's rm by name (which removes it), the boot's answer
    // comes late with its id, and the by-id removal acts on the daemon but its answer is lost: a stranded id beside a newer session.
    const daemon = daemonWithHeldRemovals();
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    daemon.holdRun(1, { createdEarly: true });
    const boot = settled(desktop.start());
    await daemon.runEntered(1);
    expect([...daemon.containers.keys()]).toEqual([daemon.idOf(1)]);
    const abandoning = settled(desktop.stop()); // rm#1 by name removes the early container
    await vi.advanceTimersByTimeAsync(OVERTAKEN_BOOT_WAIT_MS);
    await flush();
    expect((await abandoning).error).toBeUndefined();
    expect(daemon.containers.size).toBe(0);
    expect((await settled(desktop.start())).error).toBeUndefined(); // run#2: the newer session, bbbb...
    daemon.loseRm(2); // the abandoned boot's by-id removal (rm#2) acts, but its answer is lost
    daemon.releaseRun(1, "create");
    expect((await boot).error).toBeInstanceOf(DesktopBootOvertakenError);
    expect(desktop.isRunning()).toBe(true);
    expect([...daemon.containers.keys()]).toEqual([daemon.idOf(2)]);
    expect(daemon.removalsSent()).toEqual([`rm#1 ${NAME}`, "rm#2 aaaa…"]);
    daemon.failRm(3); // the next Stop's by-id retry fails too
    const failing = settled(desktop.stop());
    const queued = settled(desktop.start());
    expect((await failing).error).toMatchObject({ message: expect.stringMatching(/could not confirm removal of a container an abandoned desktop start created/) });
    expect(daemon.removalsSent()).toEqual([`rm#1 ${NAME}`, "rm#2 aaaa…", "rm#3 aaaa…"]); // no removal by the shared name
    expect((await queued).error).toBeUndefined(); // resolves against the desktop that really is running
    expect(daemon.runs()).toBe(2);
    expect(desktop.isRunning()).toBe(true);
    expect([...daemon.containers.keys()]).toEqual([daemon.idOf(2)]); // the newer session is untouched
    await expect(desktop.windowTitles()).resolves.toEqual([]);
    expect((await settled(desktop.stop())).error).toBeUndefined(); // retries by id ("No such container" confirms), then removes the running one by name
    expect(daemon.removalsSent()).toEqual([`rm#1 ${NAME}`, "rm#2 aaaa…", "rm#3 aaaa…", "rm#4 aaaa…", `rm#5 ${NAME}`]);
    expect(daemon.containers.size).toBe(0);
    expect(desktop.isRunning()).toBe(false);
    expect((await settled(desktop.start())).error).toBeUndefined();
  });
});

describe("r8 lens P3-6: the exec timeout paths", () => {
  it("a second exec that times out while the first one's timeout cleanup is in flight joins it: one removal, both report removed", async () => {
    const daemon = daemonWithHeldRemovals();
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    await desktop.start();
    daemon.holdExec(2);
    daemon.holdExec(3);
    daemon.holdRm(1);
    const first = settled(desktop.windowTitles());
    const second = settled(desktop.activeWindowTitle());
    await daemon.execEntered(2);
    await daemon.execEntered(3);
    daemon.releaseExec(2, "timeout");
    await daemon.rmEntered(1);
    daemon.releaseExec(3, "timeout"); // lands with running=false and timeoutCleanup set
    await flush();
    expect(daemon.removalsSent()).toEqual([`rm#1 ${NAME}`]);
    daemon.releaseRm(1);
    expect((await first).error).toMatchObject({ message: expect.stringMatching(/timed out; the container is removed/) });
    expect((await second).error).toMatchObject({ message: expect.stringMatching(/timed out; the container is removed/) });
    expect(daemon.removalsSent()).toEqual([`rm#1 ${NAME}`]);
    expect(desktop.isRunning()).toBe(false);
    expect((await settled(desktop.start())).error).toMatchObject({ message: expect.stringMatching(/blocked after an action timed out/) });
    expect((await settled(desktop.stop())).error).toBeUndefined();
    expect((await settled(desktop.start())).error).toBeUndefined();
  });

  it("when the shared cleanup cannot confirm removal, both execs report it and the desktop stays blocked until a Stop confirms", async () => {
    const daemon = daemonWithHeldRemovals();
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    await desktop.start();
    daemon.holdExec(2);
    daemon.holdExec(3);
    daemon.holdRm(1);
    daemon.failRm(1);
    const first = settled(desktop.windowTitles());
    const second = settled(desktop.activeWindowTitle());
    await daemon.execEntered(2);
    await daemon.execEntered(3);
    daemon.releaseExec(2, "timeout");
    await daemon.rmEntered(1);
    daemon.releaseExec(3, "timeout");
    await flush();
    daemon.releaseRm(1);
    for (const outcome of [await first, await second]) expect(outcome.error).toMatchObject({ message: expect.stringMatching(/termination is unconfirmed and the desktop remains blocked/) });
    expect(daemon.containers.size).toBe(1);
    expect((await settled(desktop.start())).error).toMatchObject({ message: expect.stringMatching(/blocked after an action timed out/) });
    expect((await settled(desktop.stop())).error).toBeUndefined();
    expect(daemon.containers.size).toBe(0);
    expect((await settled(desktop.start())).error).toBeUndefined();
  });

  it("a timeout that lands mid-Stop removes by name beside the Stop: a start queued behind it is refused until a Stop confirms, and no newer container is touched", async () => {
    const daemon = daemonWithHeldRemovals();
    const desktop = new DockerDesktop({ runner: daemon.runner, name: NAME });
    await desktop.start();
    daemon.holdExec(2);
    daemon.holdRm(1);
    const shot = settled(desktop.screenshot());
    await daemon.execEntered(2);
    const stopping = settled(desktop.stop());
    await daemon.rmEntered(1);
    const queued = settled(desktop.start());
    daemon.releaseExec(2, "timeout"); // running is still true: the timeout's own removal (rm#2) runs beside the Stop's
    expect((await shot).error).toMatchObject({ message: expect.stringMatching(/timed out; the container is removed/) });
    daemon.releaseRm(1);
    expect((await stopping).error).toBeUndefined();
    expect((await queued).error).toMatchObject({ message: expect.stringMatching(/blocked after an action timed out/) });
    expect(daemon.runs()).toBe(1); // never booted during a removal by name
    expect(daemon.containers.size).toBe(0);
    expect((await settled(desktop.stop())).error).toBeUndefined(); // confirms the cleanup
    expect((await settled(desktop.start())).error).toBeUndefined();
    expect(daemon.runs()).toBe(2);
    expect([...daemon.containers.keys()]).toEqual([daemon.idOf(2)]);
    expect(desktop.isRunning()).toBe(true);
  });
});

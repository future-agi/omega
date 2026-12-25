import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveScheduleSurfaceBeaconPath } from "../schedule-daemon.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { watchSchedules } from "./schedule-watch.js";
import { FileScheduledTaskStore, resolveScheduledTaskStorePath } from "./scheduler-store.js";
import { type ScheduledTask, SchedulerService } from "./scheduler.js";

/** The disk as it is asked where nothing waits. */
const drive = vi.hoisted(() => ({ asked: 0, open: 0, isSilent: false }));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const watched =
    <A extends unknown[], R>(ask: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      drive.asked += 1;
      if (drive.isSilent) return new Promise<R>(() => undefined);
      drive.open += 1;
      return ask(...args).finally(() => (drive.open -= 1));
    };
  return {
    ...real,
    stat: watched(real.stat),
    writeFile: watched(real.writeFile),
    rename: watched(real.rename),
  };
});

let root: string;
let env: NodeJS.ProcessEnv;
let stop: (() => void) | undefined;
/** The times, in seconds, at which the disk was read while the chat waited. */
let runs: number[];
let fired: string[];
let scheduler: SchedulerService | undefined;
let start: number;

const file = (): string => resolveScheduledTaskStorePath(root);
const seconds = (): number => Math.round((Date.now() - start) / 1_000);
const decide = (decision: "trusted" | "reduced"): unknown =>
  recordDirectoryTrustDecision({ workspaceRoot: root, decision, sessionId: "fixture", env });

function open(): void {
  scheduler = undefined;
  stop = watchSchedules({
    workspaceRoot: root,
    env,
    scheduler: () => scheduler,
    run: () => {
      runs.push(seconds());
      try {
        scheduler ??= new SchedulerService({
          now: () => Date.now(),
          store: new FileScheduledTaskStore(file()),
          run: (task) => void fired.push(`${task.prompt} at ${seconds()}`),
        });
      } catch {
        return; // the chat says that the file cannot be read
      }
      scheduler.settle(() => false);
      for (const task of scheduler.cutOff(({ pid }) => pid === 1_000_001))
        fired.push(`cut off: ${task.prompt}`);
      scheduler.tick();
    },
  });
}
async function pass(time: number): Promise<void> {
  for (let left = time; left > 0; left -= 2) {
    await vi.advanceTimersByTimeAsync(2_000);
    do await new Promise((resolve) => setImmediate(resolve));
    while (drive.open > 0);
  }
}
const save = (tasks: readonly unknown[]): void => {
  mkdirSync(path.dirname(file()), { recursive: true });
  writeFileSync(file(), JSON.stringify(tasks));
};
const once = (
  prompt: string,
  inSeconds: number,
  more: Partial<ScheduledTask> = {},
): ScheduledTask => ({
  id: `sch_${prompt}`,
  prompt,
  trigger: { kind: "once", at: Date.now() + inSeconds * 1_000 },
  status: "pending",
  createdAt: Date.now(),
  fireCount: 0,
  ...more,
});

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-schedule-watch-"));
  env = { OMEGA_HOME: path.join(root, "home") };
  runs = [];
  fired = [];
  Object.assign(drive, { asked: 0, open: 0, isSilent: false });
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  start = Date.now();
  decide("trusted");
});
afterEach(() => {
  stop?.();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

describe("the scheduled tasks of an open chat", () => {
  it("cost an idle chat without tasks no waiting, and three questions each half minute", async () => {
    open();
    await pass(60);
    runs = [];
    drive.asked = 0;
    await pass(600);
    expect(runs).toEqual([]);
    expect(drive.asked).toBe(3 * 20);
    expect(existsSync(resolveScheduleSurfaceBeaconPath(root))).toBe(false);
  });

  it("wait in memory and run at their time", async () => {
    save([once("first", 100), once("second", 200)]);
    open();
    await pass(90);
    expect(runs.length).toBeLessThanOrEqual(2);
    await pass(130);
    expect(fired).toEqual(["first at 100", "second at 200"]);
    const before = runs.length;
    await pass(300);
    expect(runs.length - before).toBeLessThanOrEqual(1);
  });

  it("run only in the window that knows them: one made in another window is not run here", async () => {
    save([once("known", 200)]);
    open();
    await pass(10);
    const other = new SchedulerService({
      now: () => Date.now(),
      store: new FileScheduledTaskStore(file()),
      run: () => undefined,
    });
    other.add({
      prompt: "of the other window",
      trigger: { kind: "once", at: Date.now() + 10_000 },
    });
    await pass(60);
    expect(fired).toEqual([]);
    await pass(140);
    expect(fired).toEqual(["known at 200"]);
  });

  it("do not run after the trust of the folder was taken back in another window", async () => {
    save([once("due later", 100)]);
    open();
    await pass(50);
    const read = runs.length;
    decide("reduced");
    await pass(32);
    expect(runs.length).toBeGreaterThan(read); // `run` asks for the trust anew and leaves the file alone then
  });

  it("are named within half a minute when the window that ran them was killed", async () => {
    const takenBy = [{ pid: 1_000_000, startedAt: "2026-01-01T00:00:00.000Z" }];
    save([once("their run", -60, { status: "fired", fireCount: 1, takenBy })]);
    open();
    await pass(40);
    expect(fired).toEqual([]);
    save([
      once("their run", -60, {
        status: "fired",
        fireCount: 1,
        takenBy: [{ ...takenBy[0]!, pid: 1_000_001 }],
      }),
    ]);
    await pass(32);
    expect(fired).toEqual(["cut off: their run"]);
  });

  it("tell the daemon that this window runs them, and only while there are any", async () => {
    save([once("soon", 30)]);
    open();
    await pass(12);
    const beacon = resolveScheduleSurfaceBeaconPath(root);
    expect(JSON.parse(readFileSync(beacon, "utf8"))).toMatchObject({
      pid: process.pid,
      surface: "tui",
    });
    await pass(60);
    rmSync(beacon);
    await pass(60);
    expect(fired).toEqual(["soon at 30"]);
    expect(existsSync(beacon)).toBe(false);
  });

  it("run soon after their file, which could not be read, can be read again", async () => {
    mkdirSync(file(), { recursive: true });
    open();
    await pass(60);
    expect(runs.length).toBeLessThanOrEqual(2); // it is read again only when it has changed
    rmSync(file(), { recursive: true });
    save([once("at last", 0)]);
    await pass(6);
    expect(fired).toHaveLength(1);
  });

  it("put one question each to a drive that does not answer, and hold nothing", async () => {
    save([once("far away", 100_000)]);
    open();
    await pass(4);
    drive.isSilent = true;
    drive.asked = 0;
    runs = [];
    await pass(600);
    expect(runs).toEqual([]);
    expect(drive.asked).toBe(3 + 1); // the look, and the sign of life
  });
});

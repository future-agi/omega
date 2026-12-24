/**
 * What becomes of a chat's schedules when the folder is trusted, or no longer trusted, while the chat is open: the
 * chat goes on with another store. No task is lost, none runs twice, and none goes into a folder that is not trusted.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { runLineModeSchedule } from "./schedule-surface.js";
import {
  drainDueScheduledTaskStore,
  ScheduledRuns,
  SchedulerService,
  type SchedulerServiceDeps,
  type ScheduledTask,
} from "./scheduler.js";
import {
  droppedSchedulesNotice,
  resolveScheduledTaskStorePath,
  workspaceScheduledTaskStore,
} from "./scheduler-store.js";

const START = Date.parse("2027-03-01T10:00:00Z");
let root: string;
let file: string;
let env: NodeJS.ProcessEnv;
let ran: string[];
let kept: string[];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  root = mkdtempSync(path.join(tmpdir(), "omega-schedules-trust-"));
  file = resolveScheduledTaskStorePath(root);
  env = { ...process.env, OMEGA_HOME: path.join(root, "home") };
  ran = [];
  kept = [];
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

const decide = (decision: "trusted" | "reduced"): void =>
  void recordDirectoryTrustDecision({ workspaceRoot: root, decision, sessionId: "test", env });
/** The scheduler of this window for the folder as it is trusted now, in place of `previous`. */
const scheduler = (
  previous?: SchedulerService,
  deps: Partial<SchedulerServiceDeps> = {},
): SchedulerService =>
  new SchedulerService({
    now: () => Date.now(),
    run: (task) => void ran.push(task.prompt),
    onKeptInWindow: (task, reason) => void kept.push(`${task.prompt}: ${reason}`),
    store: workspaceScheduledTaskStore(root, env),
    ...(previous !== undefined ? { previous } : {}),
    ...deps,
  });
const once = (prompt: string, inMs = 0) =>
  ({ prompt, trigger: { kind: "once", at: Date.now() + inMs } }) as const;
const inFile = (): ScheduledTask[] =>
  existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as ScheduledTask[]) : [];
const none = (): boolean => false;
const all = (): boolean => true;
/** The file can be read and not written, until the returned switch is called. */
function cannotWrite(): () => void {
  mkdirSync(`${file}.lock`, { recursive: true });
  return () => rmdirSync(`${file}.lock`);
}
/** What the next window does once this one is gone. */
function nextWindow(): readonly ScheduledTask[] {
  const next = scheduler();
  const lost = next.cutOff(all);
  vi.setSystemTime(Date.now() + 1_000);
  next.tick();
  vi.setSystemTime(Date.now() + 10_000);
  next.tick();
  return lost;
}

it("a run that was at its card when the folder was trusted does not run again in the next window", () => {
  const before = scheduler();
  before.add(once("one"));
  before.tick();
  before.setAsking(all, true);
  decide("trusted");
  const after = scheduler(before);
  after.settle(all); // the turn goes on
  expect(inFile()[0]?.takenBy).toMatchObject([{ pid: process.pid, asking: true }]);
  after.settle(none); // the person said no, and the turn ended
  expect(inFile()).toMatchObject([{ status: "fired", fireCount: 1 }]);
  expect(inFile()[0]).not.toHaveProperty("takenBy");
  expect(nextWindow()).toEqual([]);
  expect(ran).toEqual(["one"]);
});

it("the scheduler goes on as before while the file of the folder it now trusts cannot be read", () => {
  const before = scheduler();
  before.add(once("one"));
  before.add(once("two", 60_000));
  before.tick();
  mkdirSync(file, { recursive: true }); // a folder in the place of the file
  decide("trusted");
  expect(() => scheduler(before)).toThrow("the scheduled tasks can not be read");
  vi.setSystemTime(START + 60_000);
  before.tick();
  before.settle(none);
  rmdirSync(file);
  const after = scheduler(before);
  after.tick();
  expect(ran).toEqual(["one", "two"]);
  vi.setSystemTime(START + 120_000);
  after.add(once("three", 60_000));
  expect(inFile().map((task) => [task.prompt, task.status, task.takenBy])).toEqual([
    ["one", "fired", undefined],
    ["two", "fired", undefined],
    ["three", "pending", undefined],
  ]);
});

it("a run that was at its card when the folder was no longer trusted does not run again in the next window", () => {
  decide("trusted");
  const before = scheduler();
  before.add(once("one"));
  before.tick();
  before.setAsking(all, true);
  decide("reduced");
  const after = scheduler(before);
  after.add(once("only in this chat", 60_000));
  expect(after.setAsking(all, false)).toBeUndefined();
  expect(inFile()[0]?.takenBy).toEqual([expect.not.objectContaining({ asking: true })]);
  after.settle(none);
  after.settle(none);
  expect(inFile().map((task) => [task.prompt, task.takenBy])).toEqual([["one", undefined]]);
  decide("trusted");
  expect(nextWindow()).toEqual([]);
  expect(ran).toEqual(["one"]);
});

it.each(["no", "yes"])(
  "a run at its card is over after a %s, also when the chat was opened before the folder was trusted and has another task since",
  (answer) => {
    const opened = scheduler();
    decide("trusted");
    const before = scheduler(opened);
    before.add(once("one"));
    before.tick();
    before.setAsking(all, true);
    decide("reduced");
    const after = scheduler(before);
    after.add(once("only in this chat", 3_600_000));
    if (answer === "yes")
      expect(after.setAsking((task) => task.prompt === "one", false)).toBeUndefined();
    after.settle(none);
    expect(inFile().map((task) => [task.prompt, task.takenBy])).toEqual([["one", undefined]]);
    decide("trusted");
    expect(nextWindow()).toEqual([]);
    expect(ran).toEqual(["one"]);
  },
);

it("a task whose start failed while the file could not be written is put back when the folder's trust changed since", () => {
  decide("trusted");
  let writable = (): void => {};
  let starts = false;
  const run = (task: ScheduledTask): void => {
    if (starts) return void ran.push(task.prompt);
    writable = cannotWrite();
    throw new Error("the turn did not start");
  };
  const before = scheduler(undefined, { run });
  before.add(once("one"));
  expect(() => before.tick()).toThrow("the turn did not start");
  decide("reduced");
  const after = scheduler(before, { run });
  after.settle(none);
  writable();
  vi.setSystemTime(START + 32_000);
  after.tick();
  expect(inFile()).toMatchObject([{ status: "pending", fireCount: 0 }]);
  starts = true;
  decide("trusted");
  nextWindow();
  expect(ran).toEqual(["one"]);
});

it("line mode takes its mark off a task of the file when the folder is no longer trusted at the end of the run", async () => {
  decide("trusted");
  const trusted = workspaceScheduledTaskStore(root, env);
  scheduler().add(once("one"));
  const runs = new ScheduledRuns();
  const fire = (task: ScheduledTask): "queued" => {
    ran.push(task.prompt);
    return "queued";
  };
  await drainDueScheduledTaskStore({ store: trusted, runs, now: Date.now(), fire });
  expect(inFile()[0]?.takenBy).toHaveLength(1);
  decide("reduced");
  runs.settle(workspaceScheduledTaskStore(root, env), Date.now(), all);
  expect(inFile()[0]?.takenBy).toHaveLength(1);
  runs.settle(workspaceScheduledTaskStore(root, env), Date.now(), none);
  expect(inFile()[0]).not.toHaveProperty("takenBy");
  decide("trusted");
  expect(nextWindow()).toEqual([]);
  expect(ran).toEqual(["one"]);
});

it("a task made before the folder was trusted runs on time, not after the pause for another window's task", () => {
  const before = scheduler();
  before.add(once("one", 1_000));
  decide("trusted");
  const after = scheduler(before);
  vi.setSystemTime(START + 1_000);
  after.tick();
  expect(ran).toEqual(["one"]);
});

it("a condition that is being checked when the folder is trusted fires once", async () => {
  let answer = (_met: boolean): void => {};
  const evaluateMonitor = () => new Promise<boolean>((resolve) => (answer = resolve));
  const before = scheduler(undefined, { evaluateMonitor });
  before.add({
    prompt: "file is there",
    trigger: { kind: "monitor", check: { kind: "file-exists", path: "x" } },
  });
  const checking = before.tickMonitors();
  decide("trusted");
  const after = scheduler(before, { evaluateMonitor: async () => true });
  answer(true);
  await checking;
  await after.tickMonitors();
  vi.setSystemTime(START + 6_000); // after the pause for another window's task
  await after.tickMonitors();
  expect(ran).toEqual(["file is there"]);
});

it("tasks that cannot go into the trusted folder's file are listed, said once, run once, and go into it later", () => {
  const before = scheduler();
  const first = before.add(once("one", 1_000));
  before.add({ prompt: "after one", trigger: { kind: "event", event: `task:${first.id}` } });
  const dropped = before.add(once("dropped", 1_000));
  before.add(once("later", 3_600_000));
  decide("trusted");
  const writable = cannotWrite();
  const after = scheduler(before);
  expect(after.list().map((task) => task.prompt)).toEqual(["one", "after one", "dropped", "later"]);
  after.tick();
  after.tick();
  expect(kept).toHaveLength(4);
  expect(kept[0]).toContain("one: Omega cannot save .omega/scheduled-tasks.json");
  expect(after.cancel(dropped.id)).toBe(true);
  after.add(once("new", 1_000));
  vi.setSystemTime(START + 1_000);
  after.tick();
  after.tick();
  expect(ran).toEqual(["one", "new", "after one"]);
  expect(inFile()).toEqual([]);
  after.settle(none);
  writable();
  vi.setSystemTime(START + 32_000);
  after.tick();
  expect(
    inFile()
      .map((task) => [task.prompt, task.status, task.takenBy])
      .sort(),
  ).toEqual([
    ["after one", "fired", undefined],
    ["dropped", "cancelled", undefined],
    ["later", "pending", undefined],
    ["new", "fired", undefined],
    ["one", "fired", undefined],
  ]);
  expect(nextWindow()).toEqual([]);
  expect(ran).toEqual(["one", "new", "after one"]);
});

it("a due task of the file that cannot be saved as taken does not hold back this window's own tasks", () => {
  decide("trusted");
  scheduler().add(once("in the file", 1_000));
  decide("reduced");
  const before = scheduler();
  before.add(once("one", 40_000));
  decide("trusted");
  const writable = cannotWrite();
  const after = scheduler(before);
  for (const at of [10_000, 40_000, 41_000, 75_000]) {
    vi.setSystemTime(START + at);
    after.tick();
  }
  expect(ran).toEqual(["one"]);
  writable();
  vi.setSystemTime(START + 120_000);
  after.tick();
  expect(ran).toEqual(["one", "in the file"]);
});

it("line mode lists, cancels and runs such tasks too, and nothing goes into the folder once it is not trusted", async () => {
  const command = (line: string) => runLineModeSchedule(root, line, false, Date.now(), env);
  command("/schedule in 5s one");
  command("/schedule in 2h later");
  decide("trusted");
  const writable = cannotWrite();
  expect(command("/schedule list")).toMatch(/one\n.*later\n$/u);
  const id = /sch_\S+/u.exec(command("/schedule list").split("\n")[1]!)![0];
  expect(command(`/schedule cancel ${id}`)).toContain(`cancelled ${id}`);
  const runs = new ScheduledRuns();
  vi.setSystemTime(START + 5_000);
  for (let time = 0; time < 2; time += 1) {
    const store = workspaceScheduledTaskStore(root, env);
    await drainDueScheduledTaskStore({
      store,
      runs,
      now: Date.now(),
      fire: (task) => void ran.push(task.prompt),
    });
  }
  expect(ran).toEqual(["one"]);
  const open = workspaceScheduledTaskStore(root, env);
  decide("reduced");
  writable();
  vi.setSystemTime(START + 60_000);
  expect(open.load()).toHaveLength(2);
  expect(inFile()).toEqual([]);
  decide("trusted");
  expect(droppedSchedulesNotice(root, env)).toBeUndefined();
  expect(inFile().map((task) => task.status)).toEqual(["fired", "cancelled"]);
});

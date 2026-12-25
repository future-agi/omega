/**
 * A command monitor that a person confirmed goes on in the window it was made in, although the task list is read from
 * the file again before each check. The yes lasts as long as that window, and nothing in the file can give one.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import {
  admitScheduleTrigger,
  checkMonitorTick,
  type MonitorOrigin,
} from "./schedule-monitor-admission.js";
import {
  type ScheduledTask,
  type ScheduledTaskStore,
  SchedulerService,
  type SchedulerServiceDeps,
} from "./scheduler.js";
import {
  FileScheduledTaskStore,
  resolveScheduledTaskStorePath,
  workspaceScheduledTaskStore,
} from "./scheduler-store.js";

const CARD = 'eval "test -f done.txt"';
const REDIRECT = "echo t >> ticks.log; test -f done.txt";
let root: string;
let file: string;
let sandbox: LocalSandbox;
let fired: string[];
let stopped: string[];
let asked: string[];

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-monitor-windows-"));
  file = resolveScheduledTaskStorePath(root);
  sandbox = new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" }));
  [fired, stopped, asked] = [[], [], []];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A chat window's scheduler. It checks and runs a command the way the full-screen chat does. */
const openWindow = (
  name: string,
  deps: Partial<SchedulerServiceDeps> = {},
  store: ScheduledTaskStore = new FileScheduledTaskStore(file),
): SchedulerService =>
  new SchedulerService({
    now: () => Date.now(),
    run: (task) => void fired.push(`${name}: ${task.prompt}`),
    evaluateMonitor: async (check) => {
      if (check.kind !== "command") return false;
      const verdict = await checkMonitorTick(check, (command) => sandbox.inspectCommand(command));
      if (!verdict.run) return { stop: verdict.stop };
      const { exitCode } = await sandbox.run({ command: "sh", args: ["-c", check.command] });
      return exitCode === 0;
    },
    onMonitorStopped: (_task, reason) => void stopped.push(`${name}: ${reason}`),
    store,
    ...deps,
  });
const watch = async (scheduler: SchedulerService, command: string, origin: MonitorOrigin) => {
  const trigger = await admitScheduleTrigger(
    { kind: "monitor", check: { kind: "command", command } },
    {
      inspect: (line) => sandbox.inspectCommand(line),
      confirm: async ({ factor }) => asked.push(String(factor)) > 0,
    },
    origin,
  );
  return scheduler.add({ prompt: "go on", trigger });
};
const finish = (): void => writeFileSync(path.join(root, "done.txt"), "");
const inFile = (): ScheduledTask[] => JSON.parse(readFileSync(file, "utf8")) as ScheduledTask[];
const edit = (change: (task: ScheduledTask) => unknown): void =>
  writeFileSync(file, JSON.stringify(inFile().map(change)));
/** The file as it is while the window that made the monitor is another process. */
const madeByAnotherProcess = (): void =>
  edit((task) => ({ ...task, watchedBy: { ...task.watchedBy, pid: process.pid + 1 } }));

describe("a confirmed command monitor in the window that made it", () => {
  it.each([
    [CARD, "operator", ["unresolvable_shell_construct"]],
    [CARD, "model", ["unresolvable_shell_construct"]],
    [REDIRECT, "operator", []],
    [REDIRECT, "model", ["writes_workspace_file"]],
  ] as const)(
    "goes on until its command succeeds: %s, by the %s",
    async (command, origin, cards) => {
      const a = openWindow("a");
      await watch(a, command, origin);
      expect(asked).toEqual(cards);
      await a.tickMonitors();
      await a.tickMonitors();
      expect([fired, stopped, inFile()[0]?.status]).toEqual([[], [], "monitoring"]);
      finish();
      await a.tickMonitors();
      await a.tickMonitors();
      expect([fired, stopped, inFile()[0]?.status]).toEqual([["a: go on"], [], "fired"]);
    },
  );

  it("goes on when the folder is trusted meanwhile, and the task moves into the file", async () => {
    const env = { ...process.env, OMEGA_HOME: path.join(root, "home") };
    const store = () => workspaceScheduledTaskStore(root, env);
    const before = openWindow("a", {}, store());
    await watch(before, CARD, "operator");
    await before.tickMonitors();
    expect(existsSync(file)).toBe(false);
    recordDirectoryTrustDecision({ workspaceRoot: root, decision: "trusted", sessionId: "t", env });
    const after = openWindow("a", { previous: before }, store());
    await after.tickMonitors();
    await after.tickMonitors();
    expect([inFile()[0]?.status, stopped]).toEqual(["monitoring", []]);
    finish();
    await after.tickMonitors();
    expect(fired).toEqual(["a: go on"]);
  });

  it("stops when the file has another command for it, whatever the file says was confirmed", async () => {
    const a = openWindow("a");
    await watch(a, CARD, "operator");
    const command = 'eval "touch other.txt"';
    const confirmed = ["unresolvable_shell_construct", "unresolvable_path_shape"];
    edit((task) => ({
      ...task,
      trigger: { kind: "monitor", check: { kind: "command", command, confirmed } },
    }));
    await a.tickMonitors();
    expect(stopped).toEqual([expect.stringContaining("was not given on this machine")]);
    expect([existsSync(path.join(root, "other.txt")), inFile()[0]?.status]).toEqual([
      false,
      "cancelled",
    ]);
  });

  it("does not take its yes to another task with the same command", async () => {
    const a = openWindow("a");
    await watch(a, CARD, "operator");
    const [task] = inFile();
    writeFileSync(file, JSON.stringify([task, { ...task, id: "copied" }]));
    const b = openWindow("a", { previous: a });
    await b.tickMonitors();
    expect(inFile().map(({ id, status }) => [id, status])).toEqual([
      [task?.id, "monitoring"],
      ["copied", "cancelled"],
    ]);
  });

  it("stays over once it was cancelled, also when an older copy of the file comes back", async () => {
    const a = openWindow("a");
    const { id } = await watch(a, CARD, "operator");
    const older = readFileSync(file, "utf8");
    a.cancel(id);
    await a.tickMonitors();
    writeFileSync(file, older);
    finish();
    await a.tickMonitors();
    expect([fired, stopped.length, inFile()[0]?.status]).toEqual([[], 1, "cancelled"]);
  });
});

describe("a confirmed command monitor and the other windows", () => {
  it("is left alone by a window without the yes while the window that made it is open", async () => {
    const a = openWindow("a");
    await watch(a, REDIRECT, "operator");
    madeByAnotherProcess();
    const isGone = { value: false };
    const b = openWindow("b", { isGone: () => isGone.value });
    await b.tickMonitors();
    expect([stopped, inFile()[0]?.status]).toEqual([[], "monitoring"]);
    expect(existsSync(path.join(root, "ticks.log"))).toBe(false); // and b has not run it
    isGone.value = true; // killed
    await b.tickMonitors();
    expect(stopped).toEqual([expect.stringMatching(/^b: .*was not given on this machine/)]);
    expect(inFile()[0]?.status).toBe("cancelled");
  });

  it("is fired by the window that made it, with another one open", async () => {
    const a = openWindow("a");
    await watch(a, CARD, "operator");
    madeByAnotherProcess();
    const b = openWindow("b", { isGone: () => false });
    finish();
    await b.tickMonitors();
    await a.tickMonitors();
    await b.tickMonitors();
    expect([fired, stopped, inFile()[0]?.status]).toEqual([["a: go on"], [], "fired"]);
  });

  it("is stopped by the next window once the one that made it has closed", async () => {
    const a = openWindow("a");
    await watch(a, CARD, "operator");
    madeByAnotherProcess();
    a.leaveMonitors();
    expect(inFile()[0]).not.toHaveProperty("watchedBy");
    // The closed chat's process can still be there: /restart and /cd start the next chat from it.
    await openWindow("b", { isGone: () => false }).tickMonitors();
    expect([stopped.length, inFile()[0]?.status]).toEqual([1, "cancelled"]);
  });

  it.each([
    { watchedBy: { pid: 1, startedAt: "2020-01-01T00:00:00.000Z" } },
    { watchedBy: null },
    { watchedBy: "me" },
    { watchedBy: { pid: "1" } },
  ])("does not run a command for a mark in the file: %j", async (mark) => {
    openWindow("closed").add({
      prompt: "go on",
      trigger: { kind: "monitor", check: { kind: "command", command: REDIRECT, confirmed: [] } },
    });
    edit((task) => ({ ...task, ...mark }));
    finish();
    const b = openWindow("b", { isGone: () => false });
    await b.tickMonitors();
    await b.tickMonitors();
    expect([fired, existsSync(path.join(root, "ticks.log"))]).toEqual([[], false]);
  });
});

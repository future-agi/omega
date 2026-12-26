/**
 * `/schedule` tasks in line mode (`omega chat --no-tui`), with the workspace's own `.omega/scheduled-tasks.json`: a run
 * starts only once it is saved as taken. The full-screen chat has the same cases in `tui/App.scheduled-runs.test.tsx`.
 */
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { scheduleCutOffNotice } from "./schedule-surface.js";
import {
  drainDueScheduledTaskStore,
  InMemoryScheduledTaskStore,
  ScheduledRuns,
  SchedulerService,
  type ScheduledTask,
} from "./scheduler.js";
import { FileScheduledTaskStore, resolveScheduledTaskStorePath } from "./scheduler-store.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const once = (id: string, extra: Partial<ScheduledTask> = {}): ScheduledTask => ({
  id,
  prompt: `Describe fixture ${id}.`,
  status: "pending",
  fireCount: 0,
  createdAt: 0,
  trigger: { kind: "once", at: 1 },
  ...extra,
});

function workspaceWith(tasks: readonly ScheduledTask[]) {
  const root = mkdtempSync(path.join(tmpdir(), "omega-scheduled-runs-"));
  const file = resolveScheduledTaskStorePath(root);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(tasks));
  recordDirectoryTrustDecision({
    workspaceRoot: root,
    decision: "trusted",
    sessionId: "fixture",
    env: { OMEGA_HOME: path.join(root, "home") },
  });
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const saved = (id: string): ScheduledTask | undefined =>
    (JSON.parse(readFileSync(file, "utf8")) as ScheduledTask[]).find((task) => task.id === id);
  return { root, file, saved };
}

async function lineChat(
  root: string,
  input: AsyncIterable<string> | readonly string[],
  options: {
    args?: string[];
    person?: boolean;
    piped?: "in" | "out";
    onCall?: (signal?: AbortSignal) => unknown;
  } = {},
) {
  const sent: string[] = [];
  let output = "";
  const provider: ModelProvider = {
    id: "fixture-schedule",
    supports: ["text"],
    async generate(request) {
      sent.push(
        String(request.messages.filter((message) => message.role === "user").at(-1)?.content),
      );
      await options.onCall?.(request.signal);
      return { content: "Fixture reply." };
    },
  };
  await chatCommand(
    ["--model", provider.id, "--no-tui", "--no-society-auto", ...(options.args ?? [])],
    {
      workspace: root,
      provider,
      env: { OMEGA_HOME: path.join(root, "home") },
      color: false,
      isTty: options.person === true && options.piped !== "out",
      stdinIsTty: options.person === true && options.piped !== "in",
      stdin: (async function* () {
        yield* input;
      })(),
      stdout: {
        write: (chunk: string) => {
          output += chunk;
          return true;
        },
      },
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
    },
  );
  return { sent, output };
}

const count = (text: string, part: string): number => text.split(part).length - 1;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("line chat and a schedule that cannot be saved", () => {
  it("sends the person's questions, not the task, says why once, and runs the task once it can save again", async () => {
    const { root, file, saved } = workspaceWith([once("one")]);
    mkdirSync(`${file}.lock`); // no process can take the lock, so nothing can be saved
    const saves = vi.spyOn(FileScheduledTaskStore.prototype, "update");
    async function* input() {
      for (const question of ["First question.", "Second question.", "Third question."]) {
        yield question;
        await pause(1_100); // the schedule is looked at once a second at most
      }
      expect(saves).toHaveBeenCalledTimes(1); // not again at every look: a pause of 30 seconds
      rmdirSync(`${file}.lock`);
      const offset = 31_000,
        now = Date.now.bind(Date);
      vi.spyOn(Date, "now").mockImplementation(() => now() + offset);
      yield "Fourth question.";
      yield "/exit";
    }
    const { sent, output } = await lineChat(root, input());
    expect(sent).toEqual([
      "First question.",
      "Second question.",
      "Third question.",
      "Fourth question.",
      "Describe fixture one.",
    ]);
    expect(
      count(
        output,
        "scheduled tasks not started: Omega cannot save .omega/scheduled-tasks.json (EISDIR).",
      ),
    ).toBe(1);
    expect(saved("one")).toMatchObject({ status: "fired", fireCount: 1 });
  }, 60_000);

  it("does not start a task while another process holds the store's lock", async () => {
    const { root, file, saved } = workspaceWith([once("one")]);
    writeFileSync(
      `${file}.lock`,
      JSON.stringify({ pid: process.ppid, threadId: 0, token: "another-window" }),
    );
    const later = new Date(Date.now() + 600_000);
    utimesSync(`${file}.lock`, later, later); // it never looks left behind
    const { sent, output } = await lineChat(root, [
      "A typed question.",
      "/schedule cancel one",
      "/schedule in 5m later",
      "/exit",
    ]);
    expect(sent).toEqual(["A typed question."]);
    expect(output).toContain("(another Omega window is using it)");
    expect(output).toContain("not cancelled: Omega cannot save");
    expect(output).toMatch(/scheduled sch_.* later\n/u);
    expect(
      count(
        output,
        "lives only until this window closes, unless it can be saved before then: Omega cannot save",
      ),
    ).toBe(1);
    expect(output).toContain(
      "1 scheduled task will not run: Omega could not write .omega/scheduled-tasks.json.",
    );
    expect(saved("one")).toMatchObject({ status: "pending", fireCount: 0 });
  }, 60_000);
});

it("line chat runs the due tasks and then the one chained to the first", async () => {
  const { root, saved } = workspaceWith([
    once("one"),
    once("after", { status: "waiting", trigger: { kind: "event", event: "task:one" } }),
    once("two"),
  ]);
  const marks: unknown[] = [];
  const { sent } = await lineChat(root, ["/exit"], {
    onCall: () => marks.push(["one", "two", "after"].map((id) => saved(id)?.takenBy?.[0]?.pid)),
  });
  expect(sent).toEqual([
    "Describe fixture one.",
    "Describe fixture two.",
    "Describe fixture after.",
  ]);
  // Each stays marked with this process until its own turn has ended, so a kill in between loses none without a word.
  const pid = process.pid;
  expect(marks).toEqual([
    [pid, pid, pid],
    [undefined, pid, pid],
    [undefined, undefined, pid],
  ]);
  expect(["one", "two", "after"].map((id) => saved(id)?.takenBy)).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
}, 60_000);

it("a line chat takes the mark off the first of two equal prompts once its own turn has ended", async () => {
  const prompt = "Describe both fixtures.";
  const { root, saved } = workspaceWith([once("one", { prompt }), once("two", { prompt })]);
  const marks: unknown[] = [];
  await lineChat(root, ["/exit"], {
    onCall: () => marks.push(["one", "two"].map((id) => saved(id)?.takenBy?.length)),
  });
  expect(marks).toEqual([
    [1, 1],
    [undefined, 1],
  ]);
}, 60_000);

it("a line chat does not run a task that another window takes while it looks at the schedule", async () => {
  const { root, file, saved } = workspaceWith([once("one"), once("two")]);
  const load = FileScheduledTaskStore.prototype.load;
  let otherWindow: unknown;
  vi.spyOn(FileScheduledTaskStore.prototype, "load").mockImplementation(function (
    this: FileScheduledTaskStore,
  ) {
    const seen = load.call(this);
    otherWindow ??= new ScheduledRuns().take(new FileScheduledTaskStore(file), seen[0]!, 10);
    return seen;
  });
  const { sent } = await lineChat(root, ["/exit"]);
  expect(otherWindow).toMatchObject([{ id: "one" }]);
  expect(sent).toEqual(["Describe fixture two."]);
  expect(["one", "two"].map((id) => saved(id)?.fireCount)).toEqual([1, 1]);
}, 60_000);

it("a line chat that is ended from outside keeps the marks of the tasks whose run has not ended", async () => {
  const { root, saved } = workspaceWith([once("one"), once("two")]);
  // `--timeout` ends the chat by the same way as SIGTERM, in this process.
  const { sent } = await lineChat(root, ["/exit"], {
    args: ["--timeout", "8s"],
    onCall: (signal) =>
      new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason))),
  });
  expect(sent).toEqual(["Describe fixture one."]);
  for (const id of ["one", "two"]) expect(saved(id)?.takenBy).toMatchObject([{ pid: process.pid }]);
}, 60_000);

it("a run whose window was killed is named by the next window of a person, not by a script", async () => {
  const killed = { pid: spawnSync("true").pid, startedAt: new Date().toISOString() };
  const { root, saved } = workspaceWith([
    once("lost", { status: "fired", fireCount: 1, takenBy: [killed] }),
  ]);
  const notice = "scheduled task lost was cut off: its window closed before the run ended.";
  const stderr = vi.spyOn(process.stderr, "write");
  // A script start is told by any one of these: its arguments also count in a terminal.
  for (const options of [
    { args: ["--json"], person: true },
    { args: ["-p", "hello"], person: true },
    { args: ["hello"], person: true },
    { piped: "in" as const, person: true },
    { piped: "out" as const, person: true },
    { person: false },
  ]) {
    expect((await lineChat(root, ["/exit"], options)).output).not.toContain("cut off");
    expect(saved("lost")?.takenBy).toEqual([killed]);
  }
  expect(stderr.mock.calls.join("")).not.toContain("cut off");
  const first = await lineChat(root, ["/exit"], { person: true });
  expect(count(first.output, notice)).toBe(1);
  expect(first.output).toContain("Its prompt: Describe fixture lost.");
  expect((await lineChat(root, ["/exit"], { person: true })).output).not.toContain("cut off");
}, 60_000);

describe("the saved schedule", () => {
  it("runs a due time once although the file is put back from a copy, and then keeps its rhythm", async () => {
    const { file } = workspaceWith([
      once("every", {
        status: "recurring",
        trigger: { kind: "every", intervalMs: 1_000, nextAt: 5 },
      }),
    ]);
    const copy = readFileSync(file, "utf8");
    const runs = new ScheduledRuns();
    const ran: number[] = [];
    const drain = (now: number) =>
      drainDueScheduledTaskStore({
        store: new FileScheduledTaskStore(file),
        runs,
        now,
        fire: () => {
          ran.push(now);
        },
      });
    await drain(10);
    writeFileSync(file, copy);
    for (const now of [20, 1_015, 1_020, 2_020]) await drain(now);
    expect(ran).toEqual([10, 1_020, 2_020]);
  });

  it("puts a run that did not start back, with the task chained to it", async () => {
    const { file, saved } = workspaceWith([
      once("one"),
      once("after", { status: "waiting", trigger: { kind: "event", event: "task:one" } }),
    ]);
    const before = readFileSync(file, "utf8");
    const runs = new ScheduledRuns();
    const store = new FileScheduledTaskStore(file);
    await drainDueScheduledTaskStore({
      store,
      runs,
      now: 10,
      fire: () => {
        throw new Error("no runner");
      },
    });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(JSON.parse(before));
    const ran: string[] = [];
    await drainDueScheduledTaskStore({
      store,
      runs,
      now: 11,
      fire: (task) => {
        ran.push(task.id);
      },
    });
    expect(ran).toEqual(["one", "after"]);
    expect(saved("after")).toMatchObject({ status: "fired" });
  });

  it("keeps what another window saved when this one adds a task", async () => {
    const { file, saved } = workspaceWith([once("one")]);
    const store = new FileScheduledTaskStore(file);
    store.update((tasks) => [...tasks, once("two")]);
    new FileScheduledTaskStore(file).update((tasks) =>
      tasks.map((task) => (task.id === "one" ? { ...task, status: "cancelled" } : task)),
    );
    expect([saved("one")?.status, saved("two")?.status]).toEqual(["cancelled", "pending"]);
  });
});

describe("a run whose window is gone", () => {
  const gone = { pid: 1, startedAt: "2026-01-01T00:00:00.000Z" };
  const lost = (id: string, extra: Partial<ScheduledTask> = {}): ScheduledTask =>
    once(id, { status: "fired", fireCount: 1, lastFiredAt: 7, takenBy: [gone], ...extra });
  const after = (id: string) => ({ kind: "event", event: `task:${id}` }) as const;

  it("is due again when its card was open, with the tasks that wait for it; any other is only named", () => {
    const asking = [{ ...gone, asking: true as const }];
    const store = new InMemoryScheduledTaskStore([
      lost("third", { trigger: after("second") }),
      lost("second", { trigger: after("first") }),
      lost("first", { takenBy: asking, trigger: { kind: "event", event: "go" } }),
      lost("other"),
      lost("repeating", {
        status: "recurring",
        takenBy: asking,
        trigger: { kind: "every", intervalMs: 5, nextAt: 12 },
      }),
    ]);
    const found = new ScheduledRuns().cutOff(store, 9, () => true);
    expect(found.map((task) => [task.id, task.status, task.fireCount])).toEqual([
      ["third", "waiting", 0],
      ["second", "waiting", 0],
      ["first", "pending", 0],
      ["other", "fired", 1],
      ["repeating", "recurring", 1],
    ]);
    expect(store.load()).toEqual(found);
    expect(found[2]).toMatchObject({ trigger: { kind: "once", at: 7 } });
    expect(found.filter((task) => "takenBy" in task)).toEqual([]);
  });

  it("is not named while that cannot be saved", () => {
    const store = new InMemoryScheduledTaskStore([lost("one")]);
    vi.spyOn(store, "update").mockImplementation(() => undefined as never);
    expect(new ScheduledRuns().cutOff(store, 9, () => true)).toEqual([]);
  });
});

describe("a task that could not be saved", () => {
  function service() {
    const store = new InMemoryScheduledTaskStore();
    const disk = { full: true };
    const clock = { now: 10 };
    const update = store.update.bind(store);
    Object.assign(store, {
      problem: "the disk is full",
      update: (change: Parameters<typeof update>[0]) => (disk.full ? undefined : update(change)),
    });
    const ran: string[] = [];
    const kept: string[] = [];
    let next = 0;
    const scheduler = new SchedulerService({
      now: () => clock.now,
      run: (task) => void ran.push(task.id),
      store,
      idGen: () => `t${(next += 1)}`,
      onKeptInWindow: (task, reason) => void kept.push(`${task.id}: ${reason}`),
    });
    return { scheduler, store, ran, kept, disk, clock };
  }
  const once10 = { prompt: "p", trigger: { kind: "once", at: 10 } } as const;
  const after = (id: string) =>
    ({ prompt: "p", trigger: { kind: "event", event: `task:${id}` } }) as const;

  it("runs once in this window with the tasks that wait for it, saved or not, and is saved with a later change", () => {
    const { scheduler, store, ran, kept, disk, clock } = service();
    scheduler.add(once10);
    scheduler.add(after("t1"));
    expect(kept).toEqual(["t1: the disk is full", "t2: the disk is full"]);
    scheduler.tick();
    scheduler.tick();
    expect(ran).toEqual(["t1", "t2"]);
    expect(store.load()).toEqual([]);
    scheduler.settle((task) => task.id === "t2"); // its turn has not ended
    disk.full = false;
    scheduler.add(once10);
    const file = () =>
      store.load().map((task) => [task.id, task.status, task.takenBy !== undefined]);
    expect(file()).toEqual([
      ["t1", "fired", false],
      ["t2", "fired", true],
      ["t3", "pending", false],
    ]);
    expect(scheduler.list()).toEqual(store.load());
    clock.now += 31_000; // after a save that failed, the store is left alone for 30 seconds
    scheduler.tick();
    scheduler.tick();
    scheduler.settle(() => false);
    expect(ran).toEqual(["t1", "t2", "t3"]);
    expect(file().map((task) => task[2])).toEqual([false, false, false]);
  });

  it("can be cancelled", () => {
    const { scheduler, ran } = service();
    scheduler.add(once10);
    expect(scheduler.cancel("t1")).toBe(true);
    scheduler.tick();
    expect(ran).toEqual([]);
  });
});

it("a cut-off notice points at the queue when the prompt waits there", () => {
  const cutOff = once("one", { status: "fired" });
  expect(scheduleCutOffNotice(cutOff)).toContain("schedule it anew if you still need it");
  expect(scheduleCutOffNotice(cutOff, true)).toContain(
    "Its prompt waits in the queue: /queue shows it.",
  );
  expect(scheduleCutOffNotice(cutOff, true)).not.toContain("anew");
});

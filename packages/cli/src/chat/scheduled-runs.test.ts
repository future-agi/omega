/**
 * `/schedule` tasks in line mode (`omega chat --no-tui`), with the workspace's own `.omega/scheduled-tasks.json`: a run
 * starts only once it is saved as taken. The full-screen chat has the same cases in `tui/App.scheduled-runs.test.tsx`.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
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
  TAKEN_OVER,
  type ScheduledTask,
} from "./scheduler.js";
import {
  FileScheduledTaskStore,
  resolveScheduledTaskStorePath,
  workspaceScheduledTaskStore,
} from "./scheduler-store.js";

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
    const saves = vi.spyOn(FileScheduledTaskStore.prototype, "mutate");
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
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const { sent, output } = await lineChat(root, [
      "A typed question.",
      "/schedule cancel one",
      "/schedule in 5m later",
      "/schedule list",
      "/exit",
    ]);
    expect(sent).toEqual(["A typed question."]);
    expect(output).toContain("(another Omega window is using it)");
    // What the person asks for holds in this chat, and one line says that it is not saved.
    expect(output).toMatch(/one {2}\[cancelled\]/u);
    expect(output).toMatch(/\[pending\].*later/u);
    const notSaved = `Schedules can not be saved in ${file} (another Omega window is using it). New ones and changes hold for this chat only.`;
    expect(count(stderr.mock.calls.map(([text]) => String(text)).join(""), notSaved)).toBe(1);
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
    otherWindow ??= new ScheduledRuns().take(new FileScheduledTaskStore(file), seen[0]!, 10)?.taken;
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
    store.mutate((tasks) => [...tasks, once("two")]);
    new FileScheduledTaskStore(file).mutate((tasks) =>
      tasks.map((task) => (task.id === "one" ? { ...task, status: "cancelled" } : task)),
    );
    expect([saved("one")?.status, saved("two")?.status]).toEqual(["cancelled", "pending"]);
  });
});

describe("a schedule file that cannot be written", () => {
  const drainer = (root: string, runs = new ScheduledRuns()) => {
    const ran: string[] = [];
    const store = () => workspaceScheduledTaskStore(root, { OMEGA_HOME: path.join(root, "home") });
    const drain = (now: number, fire: (task: ScheduledTask) => void = () => undefined) =>
      drainDueScheduledTaskStore({
        store: store(),
        runs,
        now,
        fire: (task) => {
          fire(task);
          ran.push(task.id);
        },
      });
    return { ran, store, drain };
  };

  it("runs a task that only this chat holds, once, and no task of the file; both are right in the file later", async () => {
    const { root, file, saved } = workspaceWith([once("in-file")]);
    const { ran, store, drain } = drainer(root);
    mkdirSync(`${file}.lock`);
    store().keep((tasks) => [...tasks, once("new")]);
    for (const now of [10, 20, 31_000]) await drain(now);
    expect(ran).toEqual(["new"]);
    expect([saved("in-file")?.status, saved("new")]).toEqual(["pending", undefined]);
    rmdirSync(`${file}.lock`);
    for (const now of [62_000, 93_000]) await drain(now);
    expect(ran).toEqual(["new", "in-file"]);
    for (const id of ["in-file", "new"]) {
      expect(saved(id)).toMatchObject({ status: "fired", fireCount: 1 });
      expect(saved(id)).not.toHaveProperty("takenBy");
    }
  });

  it("does not run a task again that another window ran while its cancel waited here", async () => {
    const { root, file, saved } = workspaceWith([once("one")]);
    const { ran, store, drain } = drainer(root);
    mkdirSync(`${file}.lock`);
    store().keep((tasks) => tasks.map((task) => ({ ...task, status: "cancelled" })));
    rmdirSync(`${file}.lock`);
    writeFileSync(file, JSON.stringify([once("one", { status: "fired", fireCount: 1 })]));
    await drain(10);
    expect(ran).toEqual([]);
    expect(saved("one")?.status).not.toBe("pending");
  });

  it("puts a run that did not start back once the file can be written", async () => {
    const { root, file, saved } = workspaceWith([once("one")]);
    const { ran, drain } = drainer(root);
    await drain(10, () => {
      mkdirSync(`${file}.lock`);
      throw new Error("no runner");
    });
    expect(saved("one")).toMatchObject({ status: "fired" });
    rmdirSync(`${file}.lock`);
    await drain(20);
    expect(ran).toEqual(["one"]);
    expect(saved("one")).toMatchObject({ status: "fired", fireCount: 1 });
  });

  it("runs each of two tasks that share an id once", async () => {
    const { root, file } = workspaceWith([
      once("same"),
      once("same", { prompt: "The other one.", createdAt: 1 }),
    ]);
    const prompts: string[] = [];
    const { drain } = drainer(root);
    for (const now of [10, 20]) await drain(now, (task) => prompts.push(task.prompt));
    expect(prompts).toEqual(["Describe fixture same.", "The other one."]);
    expect(
      (JSON.parse(readFileSync(file, "utf8")) as ScheduledTask[]).map((task) => task.fireCount),
    ).toEqual([1, 1]);
  });
});

describe("tasks of several users in one project", () => {
  const user = (root: string, userId?: string) =>
    workspaceScheduledTaskStore(root, { OMEGA_HOME: path.join(root, "home") }, undefined, userId);
  const everyone = () => [
    once("ana", { userId: "ana" }),
    once("ben", { userId: "ben" }),
    once("all"),
  ];
  const drain = async (root: string, userId?: string, runs = new ScheduledRuns()) => {
    const ran: string[] = [];
    const fire = (task: ScheduledTask) => void ran.push(task.id);
    await drainDueScheduledTaskStore({ store: user(root, userId), runs, now: 10, fire });
    return ran;
  };

  it("runs each task once, in a chat of its user, and one of no user in the first chat that looks", async () => {
    const { root, saved } = workspaceWith(everyone());
    expect(await drain(root, "ana")).toEqual(["ana", "all"]);
    expect(saved("ben")).toEqual(once("ben", { userId: "ben" }));
    expect([await drain(root), await drain(root, "ana")]).toEqual([[], []]);
    expect(await drain(root, "ben")).toEqual(["ben"]);
    for (const { id, userId } of everyone())
      expect(saved(id)).toEqual({
        ...saved(id),
        status: "fired",
        fireCount: 1,
        ...(userId ? { userId } : {}),
      });
  });

  it("names a cut-off run, and asks again, only in a chat of its user", () => {
    const takenBy = [{ pid: 1, startedAt: "2026-01-01T00:00:00.000Z", asking: true as const }];
    const lost = { status: "fired", fireCount: 1, lastFiredAt: 7, takenBy } as const;
    const { root, saved } = workspaceWith([
      once("ana", { userId: "ana", ...lost }),
      once("all", lost),
    ]);
    const cutOff = (userId?: string) =>
      new ScheduledRuns().cutOff(user(root, userId), 9, () => true).map((task) => task.id);
    expect(cutOff("ben")).toEqual(["all"]);
    expect(saved("ana")).toEqual(once("ana", { userId: "ana", ...lost }));
    expect([cutOff("ben"), cutOff()]).toEqual([[], []]);
    expect(cutOff("ana")).toEqual(["ana"]);
    expect(saved("ana")).toMatchObject({ status: "pending", fireCount: 0, userId: "ana" });
  });

  it("keeps what another user saves meanwhile, also when this chat could not write before", async () => {
    const { root, file, saved } = workspaceWith([once("ben", { userId: "ben" })]);
    const added = { userId: "ana", trigger: { kind: "once", at: 8.64e15 } } as const;
    mkdirSync(`${file}.lock`);
    user(root, "ana").keep((tasks) => [...tasks, once("new", added)]);
    expect(user(root, "ana").load()).toMatchObject([{ id: "new", userId: "ana" }]);
    expect(
      user(root, "ben")
        .load()
        .map((task) => task.id),
    ).toEqual(["ben"]);
    rmdirSync(`${file}.lock`);
    const cancelled = once("ben", { userId: "ben", status: "cancelled" });
    writeFileSync(file, JSON.stringify([cancelled, once("ben-2", { userId: "ben" })]));
    expect(await drain(root, "ana")).toEqual([]);
    expect(saved("ben")).toEqual(cancelled);
    expect(saved("ben-2")).toEqual(once("ben-2", { userId: "ben" }));
    expect(saved("new")).toEqual(once("new", added));
  });

  it("a task of no user stays nobody's when the file is gone, so that two windows run it once", () => {
    const { root, file } = workspaceWith([once("all")]);
    const ran: string[] = [];
    const windows = ["ana", "ben", undefined].map((userId) => {
      const run = (task: ScheduledTask) => void ran.push(`${userId}: ${task.id}`);
      return new SchedulerService({ now: () => 9, run, store: user(root, userId) });
    });
    rmSync(file);
    for (const window of windows) window.tick();
    expect(ran).toEqual(["ana: all"]);
    const kept = JSON.parse(readFileSync(file, "utf8")) as ScheduledTask[];
    expect(kept).toMatchObject([{ id: "all", status: "fired", fireCount: 1 }]);
    expect(kept[0]).not.toHaveProperty("userId");
  });

  it("a scheduler keeps the user of a task it made, also when the file is gone", () => {
    const { root, file, saved } = workspaceWith([]);
    const scheduler = new SchedulerService({
      now: () => 5,
      run: () => undefined,
      store: user(root, "ana"),
    });
    const far = { kind: "once", at: 8.64e15 } as const;
    const { id } = scheduler.add({ prompt: "First.", trigger: far });
    rmSync(file);
    scheduler.add({ prompt: "Second.", trigger: far });
    expect(saved(id)).toMatchObject({ prompt: "First.", userId: "ana" });
    expect(user(root, "ben").load()).toEqual([]);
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

  it("says so when another window has taken the task over, so that a yes here does not count", () => {
    const { file, saved } = workspaceWith([once("one")]);
    const store = new FileScheduledTaskStore(file);
    const runs = new ScheduledRuns();
    expect(runs.take(store, once("one"), 9)?.taken).toHaveLength(1);
    expect(runs.setAsking(store, () => true, true)).toBeUndefined();
    // A window in a container does not see this process.
    expect(new ScheduledRuns().cutOff(store, 9, () => true)).toMatchObject([{ status: "pending" }]);
    expect(runs.setAsking(store, () => true, false)).toBe(TAKEN_OVER);
    expect(saved("one")).toEqual(once("one", { lastFiredAt: 9 }));
  });

  it("is not called lost while its prompt waits in the queue of a chat that goes on", () => {
    expect(scheduleCutOffNotice(lost("one"))).toContain("It is not run again; schedule it anew");
    expect(scheduleCutOffNotice(lost("one"), true)).toContain(
      "Its prompt waits in the queue: /queue shows it. Its prompt: Describe fixture one.",
    );
  });

  it("is not named while that cannot be saved", () => {
    const store = new InMemoryScheduledTaskStore([lost("one")]);
    vi.spyOn(store, "mutate").mockImplementation((change) => {
      change(store.load());
      throw new Error("the disk is full");
    });
    expect(new ScheduledRuns().cutOff(store, 9, () => true)).toEqual([]);
  });
});

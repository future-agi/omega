import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createOmega, InMemoryMemoryStore, type AgentSpec, type ModelProvider } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import {
  formatBackgroundArtifact,
  formatBackgroundMergeUnavailable,
  formatBackgroundTasks,
} from "./background-tasks.js";
import { formatBackgroundContinueReceipt } from "./background-lane-surface.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";
import { registerLiveSession } from "./live-sessions.js";
import {
  knownBackgroundTasks,
  persistBackgroundTaskRecords,
  resolveSessionRecord,
  restoreBackgroundTaskRecords,
} from "./session-controls.js";
import { ChatSessionStoreV2 } from "./session-store-v2.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const clean of cleanups.splice(0).reverse()) clean();
});

function folder(name: string): string {
  const made = realpathSync(mkdtempSync(path.join(tmpdir(), `omega-task-list-${name}-`)));
  cleanups.push(() => rmSync(made, { recursive: true, force: true }));
  return made;
}

const AGENT: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "fixture",
  model: "task-list",
  tools: [],
};

async function savedChat() {
  const store = new ChatSessionStoreV2(path.join(folder("saved"), "chat-sessions.json"));
  return { store, record: await resolveSessionRecord(store, AGENT, "saved", "task-list") };
}

/** A chat saved in files, as the program saves it. Each window opens the files for itself. */
async function chat() {
  const workspaceRoot = folder("project");
  const home = folder("home");
  const sessionId = `task-list-${Math.random().toString(36).slice(2)}`;
  const env = { ...process.env, OMEGA_HOME: home };
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", workspaceRoot, ...args], { encoding: "utf8", stdio: "pipe" });
  git("init", "--quiet");
  git("config", "user.email", "task-list@example.invalid");
  git("config", "user.name", "Task list test");
  git("commit", "--allow-empty", "--quiet", "-m", "fixture");
  const openStore = () => new ChatSessionStoreV2(path.join(workspaceRoot, "chat-sessions.json"));
  const recordNow = () => resolveSessionRecord(openStore(), AGENT, sessionId, "task-list");
  const open = async () => {
    const waiting: ((text: string) => void)[] = [];
    const provider: ModelProvider = {
      id: "task-list",
      supports: ["text"],
      generate: (request) =>
        new Promise((resolve, reject) => {
          waiting.push((content) => resolve({ content }));
          request.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        }),
    };
    const memory = new InMemoryMemoryStore();
    const sessionStore = openStore();
    const window = await createChatBackgroundRuntime({
      browserOriginPolicy: browserOriginPolicyFromConfig({}),
      app: createOmega({ providers: [provider], memory }),
      provider,
      memory,
      tools: [],
      io: { env },
      isTty: false,
      json: true,
      sessionStore,
      sessionRecord: await resolveSessionRecord(sessionStore, AGENT, sessionId, "task-list"),
      sessionId,
      projectId: "task-list",
      workspaceRoot,
      getAgentSpec: () => AGENT,
      getHistory: () => [],
      approvedCommandPrefixes: () => [],
      maxRetries: 0,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10))),
      subagents: [
        { id: "coder", name: "Coder", scope: "all", instructions: "fixture" },
        { id: "researcher", name: "Researcher", scope: "read-only", instructions: "fixture" },
      ],
    });
    // The tasks of one window ask their model one after the other, so a second one has to wait for the first.
    const start = async (task: string, agentId = "researcher", isSecond = false) => {
      const started = await window.startBackgroundTaskFromTool({ agentId, task });
      if (!isSecond) await vi.waitFor(() => expect(waiting).toHaveLength(1), { timeout: 10_000 });
      const { worktree } = started;
      if (worktree !== undefined)
        cleanups.push(() => rmSync(worktree.path, { recursive: true, force: true }));
      return started;
    };
    const answer = async (text: string): Promise<void> => {
      waiting.shift()!(text);
      await vi.waitFor(() =>
        expect(window.tasks.some((task) => task.result?.includes(text))).toBe(true),
      );
      await window.checkpointBackgroundTasks();
    };
    const close = async (): Promise<void> => {
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      window.detachForExit();
      await window.shutdown();
      vi.restoreAllMocks();
    };
    /** What `/tasks` shows. */
    const list = async (json = false): Promise<string> => {
      await window.waitForRunningBackgroundTasks(1);
      return formatBackgroundTasks(window.tasks, json);
    };
    return { ...window, tasks: window.tasks, waiting, start, answer, close, list };
  };
  /** The other window in the list of open chats: both windows of a test are this process, and a chat leaves itself out. */
  const anotherIsOpen = () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    cleanups.push(() => child.kill("SIGKILL"));
    return registerLiveSession({
      sessionId,
      workspace: workspaceRoot,
      surface: "fullscreen",
      env,
      pid: child.pid!,
    });
  };
  const saved = async () =>
    restoreBackgroundTaskRecords(await recordNow(), { preserveRunning: true }).map(
      ({ id, task, status, result }) => ({ id, task, status, result }),
    );
  return { open, saved, anotherIsOpen };
}

describe("the background tasks of a chat that is open in two windows", () => {
  it("keeps the answer of a task that ended in one window when the other one closes last", async () => {
    const { open, saved, anotherIsOpen } = await chat();
    const first = await open();
    await first.start("read the notes");
    anotherIsOpen();
    const second = await open();
    await first.answer("The notes say yes.");
    await first.close();
    await second.close();
    expect(await saved()).toEqual([
      { id: "bg-1", task: "read the notes", status: "done", result: "The notes say yes." },
    ]);
    const later = await open();
    expect(await later.list()).toContain("The notes say yes.");
    expect(later.tasks[0]!.artifact?.result).toBe("The notes say yes.");
  }, 30_000);

  it("keeps the tasks of both, each with a number of its own", async () => {
    const { open, saved, anotherIsOpen } = await chat();
    const first = await open();
    const second = await open();
    anotherIsOpen();
    await Promise.all([first.start("one"), second.start("two")]);
    await first.start("three", "researcher", true);
    await second.answer("two is done");
    await first.answer("one is done");
    await first.close();
    await second.close();
    const tasks = await saved();
    expect(tasks.map(({ id }) => id).sort()).toEqual(["bg-1", "bg-2", "bg-3"]);
    expect(tasks.map(({ task }) => task).sort()).toEqual(["one", "three", "two"]);
    expect(tasks.find(({ task }) => task === "two")).toMatchObject({ status: "done" });
    expect(tasks.find(({ task }) => task === "one")).toMatchObject({ status: "done" });
  }, 30_000);

  it("gives no number twice when the other window has closed again", async () => {
    const { open, saved } = await chat();
    const first = await open();
    const second = await open();
    await second.start("two");
    await second.answer("two is done");
    await second.close();
    expect(await first.start("one")).toMatchObject({ id: "bg-2" });
    await first.answer("one is done");
    expect((await saved()).map(({ id, task }) => `${id} ${task}`)).toEqual([
      "bg-1 two",
      "bg-2 one",
    ]);
  }, 30_000);

  it("gives two tasks that start in the same moment two numbers, after the other window has closed", async () => {
    const { open, saved } = await chat();
    const first = await open();
    const second = await open();
    await second.start("a");
    await second.answer("a is done");
    await second.close();
    const started = await Promise.all([
      first.start("x", "researcher", true),
      first.start("y", "researcher", true),
    ]);
    expect(started.map(({ id }) => id)).toEqual(["bg-2", "bg-3"]);
    await first.checkpointBackgroundTasks();
    expect((await saved()).map(({ task }) => task)).toEqual(["a", "x", "y"]);
    await first.close();
  }, 30_000);

  it("says where a task runs, and offers nothing there that would stop or delete it", async () => {
    const { open, anotherIsOpen } = await chat();
    const first = await open();
    const { worktree } = await first.start("write the notes", "coder");
    await first.start("read the notes", "researcher", true);
    const other = anotherIsOpen();
    const second = await open();

    const text = await second.list();
    expect(text.match(/in another open window of this chat/gu)).toHaveLength(2);
    expect(text).toContain("2 running");
    expect(text).not.toMatch(/previous process|resume|cancel {2}|remove it|stale {3}/u);
    const json = JSON.parse(await second.list(true)) as { team: { tasks: { commands: object }[] } };
    for (const { commands } of json.team.tasks) expect(Object.keys(commands)).toEqual(["inspect"]);
    const task = second.tasks[0]!;
    expect(formatBackgroundArtifact(task, false)).toContain(
      "bg-1 is running in another open window of this chat.",
    );
    expect(formatBackgroundMergeUnavailable("bg-1", task, false)).toContain(
      "still running in another",
    );
    for (const id of ["bg-1", "bg-2"]) {
      expect(await second.resumeBackgroundTask(id, false)).toContain(
        "at work in another open window",
      );
      const refused = await second.continueBackgroundTask({
        id,
        message: "more",
        source: "operator",
      });
      expect(refused).toMatchObject({ ok: false, reason: "open_elsewhere" });
      expect(formatBackgroundContinueReceipt(refused, false)).toContain(
        `Not continued: ${id} \u2014 it is at work in another open window of this chat.\n`,
      );
    }
    expect(second.waiting).toEqual([]);

    // What ends there is seen here.
    writeFileSync(path.join(worktree!.path, "notes.txt"), "notes\n");
    await first.answer("The notes are written.");
    expect(await second.list()).toContain("The notes are written.");
    // The window that ran the other one is gone, so it is interrupted now.
    await first.close();
    other.close();
    expect(await second.list()).toContain("previous process ended before completion");
    await second.close();
  }, 30_000);

  it("does not run a task again that has ended in the other window since", async () => {
    const { open, anotherIsOpen } = await chat();
    const first = await open();
    await first.start("read the notes");
    const other = anotherIsOpen();
    const second = await open();
    await first.answer("The notes say yes.");
    await first.close();
    other.close();
    expect(await second.resumeBackgroundTask("bg-1", false)).toContain("already has artifact");
    expect(await second.cancelBackgroundTask("bg-1", false)).toContain("already_done");
    expect(second.waiting).toEqual([]);
    await second.close();
  }, 30_000);

  it("writes nothing over a task that it has not changed itself", async () => {
    const { store, record } = await savedChat();
    const running = { id: "bg-1", target: "researcher", task: "read the notes", carriedTurns: 0 };
    const startedAt = "2026-01-01T00:00:00.000Z";
    const interrupted = { ...running, startedAt, status: "stale" as const };
    const known = knownBackgroundTasks([interrupted]);
    const done = { ...running, startedAt, status: "done" as const, result: "The notes say yes." };
    await persistBackgroundTaskRecords(store, record.id, [done]);
    await persistBackgroundTaskRecords(store, record.id, [interrupted], known);
    const saved = async () =>
      restoreBackgroundTaskRecords((await store.get(record.id))!, { preserveRunning: true });
    expect(await saved()).toMatchObject([{ status: "done", result: "The notes say yes." }]);
    // What it changes itself is written.
    const cancelled = { ...interrupted, status: "cancelled" as const };
    await persistBackgroundTaskRecords(store, record.id, [cancelled], known);
    expect(await saved()).toMatchObject([{ status: "cancelled" }]);
  });

  it("takes care of the folder of a task that has ended in the other window since", async () => {
    const { open, anotherIsOpen } = await chat();
    const first = await open();
    const { worktree } = await first.start("write the notes", "coder");
    const other = anotherIsOpen();
    const second = await open();
    writeFileSync(path.join(worktree!.path, "notes.txt"), "notes\n");
    await first.answer("The notes are written.");
    await first.close();
    expect(existsSync(worktree!.path)).toBe(true);
    other.close();
    await second.close();
    // Git can answer too late for an exit; the next window takes care of the folder then.
    if (existsSync(worktree!.path)) await (await open()).close();
    expect(existsSync(worktree!.path)).toBe(false);
    expect(second.tasks[0]!.status).toBe("done");
  }, 30_000);

  it("notes an interrupted task in the saved chat when nobody else has it open", async () => {
    const { open, saved } = await chat();
    const first = await open();
    await first.start("read the notes");
    expect((await saved())[0]).toMatchObject({ status: "running" });
    await first.close();
    await open();
    expect((await saved())[0]).toMatchObject({ status: "stale" });
  }, 30_000);
});

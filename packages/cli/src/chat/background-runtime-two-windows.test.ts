import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import {
  createOmega,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type AgentSpec,
  type ModelProvider,
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { prepareBackgroundWorktree } from "./background-worktrees.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";
import { registerLiveSession } from "./live-sessions.js";

type Window = Awaited<ReturnType<typeof createChatBackgroundRuntime>>;
type Started = Awaited<ReturnType<Window["startBackgroundTaskFromTool"]>>;

const DAY = 24 * 60 * 60 * 1000;
const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const clean of cleanups.splice(0).reverse()) clean();
});

function folder(name: string): string {
  const made = realpathSync(mkdtempSync(path.join(tmpdir(), `omega-two-windows-${name}-`)));
  cleanups.push(() => rmSync(made, { recursive: true, force: true }));
  return made;
}

/** A project with a chat that several windows can open. Its home has the list of open chats. */
async function project(sessionId = `two-windows-${Math.random().toString(36).slice(2)}`) {
  const workspaceRoot = folder("project");
  const home = folder("home");
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", workspaceRoot, ...args], { encoding: "utf8", stdio: "pipe" });
  git("init", "--quiet");
  git("config", "user.email", "two-windows@example.invalid");
  git("config", "user.name", "Two windows test");
  git("commit", "--allow-empty", "--quiet", "-m", "fixture");
  const sessionStore = new InMemoryDurableRunStore();
  const agent: AgentSpec = {
    id: "omega-chat",
    name: "Omega Chat",
    instructions: "fixture",
    model: "two-windows",
    tools: [],
  };
  const record = await sessionStore.create({
    agent,
    input: { input: "", sessionId, workspaceId: "two-windows" },
    metadata: { chatSessionId: sessionId, projectId: "two-windows" },
  });
  const open = async () => {
    // Each lane waits for the answer the test gives it, or for its chat to close.
    const waiting: (() => void)[] = [];
    const provider: ModelProvider = {
      id: "two-windows",
      supports: ["text"],
      generate: (request) =>
        new Promise((resolve, reject) => {
          waiting.push(() => resolve({ content: "Done." }));
          request.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        }),
    };
    const memory = new InMemoryMemoryStore();
    const window = await createChatBackgroundRuntime({
      browserOriginPolicy: browserOriginPolicyFromConfig({}),
      app: createOmega({ providers: [provider], memory }),
      provider,
      memory,
      tools: [],
      io: { env: { ...process.env, OMEGA_HOME: home } },
      isTty: false,
      json: true,
      sessionStore,
      sessionRecord: (await sessionStore.get(record.id))!,
      sessionId,
      projectId: "two-windows",
      workspaceRoot,
      getAgentSpec: () => agent,
      getHistory: () => [],
      approvedCommandPrefixes: () => [],
      maxRetries: 0,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10))),
      subagents: [{ id: "coder", name: "Coder", scope: "all", instructions: "fixture" }],
    });
    const start = async (): Promise<NonNullable<Started["worktree"]>> => {
      const started = await window.startBackgroundTaskFromTool({ agentId: "coder", task: "work" });
      await vi.waitFor(() => expect(waiting).toHaveLength(1), { timeout: 10_000 });
      cleanups.push(() => rmSync(started.worktree!.path, { recursive: true, force: true }));
      return started.worktree!;
    };
    const answer = async (): Promise<void> => {
      waiting.shift()!();
      await Promise.all(window.tasks.map((task) => task.promise));
    };
    return { ...window, tasks: window.tasks, start, answer, waiting };
  };
  /** What the window writes on stderr while it closes, as the full screen closes it. */
  const close = async (window: Window): Promise<string> => {
    const said: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((text) => {
      if (!String(text).startsWith('{"worktreeSweep"')) said.push(String(text));
      return true;
    });
    window.detachForExit();
    await window.shutdown();
    spy.mockRestore();
    return said.join("");
  };
  const branches = () => git("branch", "--format=%(refname:short)").split("\n");
  /** The private git folder of a checkout, where the marks are. */
  const marks = (checkout: string): string =>
    /^gitdir: (.+)$/mu.exec(readFileSync(path.join(checkout, ".git"), "utf8"))![1]!;
  const markNames = (checkout: string): string[] =>
    readdirSync(marks(checkout)).filter((name) => name.startsWith("omega-window-"));
  return { sessionId, workspaceRoot, home, sessionStore, open, close, branches, marks, markNames };
}

const work = (checkout: string): void => writeFileSync(path.join(checkout, "work.txt"), "mine\n");

/** A process that runs until the test ends. */
function anotherProcess(): number {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  cleanups.push(() => child.kill("SIGKILL"));
  return child.pid!;
}
const endedProcess = (): number => spawnSync(process.execPath, ["-e", "0"]).pid;

describe("the same chat open in two windows", () => {
  it("keeps the checkout of a finished task when the other window closes, and takes care of it with the last one", async () => {
    const chat = await project();
    const first = await chat.open();
    const { path: checkout, branch } = await first.start();
    work(checkout);
    await first.answer();
    const second = await chat.open();
    expect(second.tasks.map((task) => task.status)).toEqual(["done"]);

    expect(await chat.close(second)).toBe("");
    expect(readFileSync(path.join(checkout, "work.txt"), "utf8")).toBe("mine\n");
    expect(chat.branches()).toContain(branch);

    const said = await chat.close(first);
    if (existsSync(checkout))
      await chat.close(await chat.open()); // git answered too late for that exit
    else expect(said).toContain("work that is not merged is saved in");
    expect(existsSync(checkout)).toBe(false);
  });

  it("keeps the checkout of a task that goes on in the first window", async () => {
    const chat = await project();
    const first = await chat.open();
    const { path: checkout } = await first.start();
    work(checkout);
    await first.answer();
    const second = await chat.open();
    expect(
      await first.continueBackgroundTask({ id: "bg-1", message: "more", source: "operator" }),
    ).toMatchObject({ ok: true, mode: "continued" });

    expect(await chat.close(second)).toBe("");
    expect(existsSync(path.join(checkout, "work.txt"))).toBe(true);
    expect(first.tasks[0]!.status).toBe("running");
    await chat.close(first);
  });

  it("keeps the checkout of a running task when the other window is stopped while it starts", async () => {
    const chat = await project();
    const first = await chat.open();
    const { path: checkout } = await first.start();
    const second = await chat.open();
    await second.shutdown(); // no detach: the full screen does this when it is stopped before it was ready
    expect(existsSync(checkout)).toBe(true);
    await chat.close(first);
  });

  it("does not resume, continue or cancel a task that runs in the other window, and resumes it when that one is closed", async () => {
    const chat = await project();
    const first = await chat.open();
    const { path: checkout } = await first.start();
    work(checkout);
    const second = await chat.open();

    expect(await second.resumeBackgroundTask("bg-1", false)).toContain(
      "Not resumed: bg-1 is at work in another open window of this chat.",
    );
    expect(await second.cancelBackgroundTask("bg-1", false)).toContain(
      "Not cancelled: bg-1 is at work in another open window of this chat.",
    );
    expect(await second.cancelBackgroundTask("bg-1", true)).toContain('"reason":"open_elsewhere"');
    expect(
      await second.continueBackgroundTask({ id: "bg-1", message: "more", source: "operator" }),
    ).toMatchObject({ ok: false, reason: "open_elsewhere" });
    expect(second.waiting).toEqual([]);
    expect(existsSync(path.join(checkout, "work.txt"))).toBe(true);

    // The window that ran it names the work it leaves behind, also while the other one is open.
    const other = registerLiveSession({
      sessionId: chat.sessionId,
      workspace: chat.workspaceRoot,
      surface: "fullscreen",
      env: { ...process.env, OMEGA_HOME: chat.home },
      pid: anotherProcess(),
    });
    expect(await chat.close(first)).toContain("(bg-1) is not merged and stays in");
    expect(chat.markNames(checkout)).toEqual([]);
    other.close();
    expect(await second.resumeBackgroundTask("bg-1", true)).toContain('"ok":true');
    expect(second.tasks[0]!.worktree?.path).toBe(checkout);
    await chat.close(second);
  });

  it("goes on in the other window with a task that is finished, and keeps its checkout there", async () => {
    const chat = await project();
    const first = await chat.open();
    const { path: checkout } = await first.start();
    work(checkout);
    await first.answer();
    const second = await chat.open();
    expect(
      await second.continueBackgroundTask({ id: "bg-1", message: "more", source: "operator" }),
    ).toMatchObject({ ok: true, mode: "continued", worktree: { path: checkout } });

    expect(await chat.close(first)).toBe("");
    expect(existsSync(path.join(checkout, "work.txt"))).toBe(true);
    expect(await chat.close(second)).toContain("(bg-1) is not merged and stays in");
  });

  it("still cancels its own task and removes its checkout while the other window is open", async () => {
    const chat = await project();
    const first = await chat.open();
    const { path: checkout } = await first.start();
    const second = await chat.open();
    expect(await first.cancelBackgroundTask("bg-1", true)).toContain('"worktreeReleased":true');
    expect(existsSync(checkout)).toBe(false);
    await chat.close(second);
    await chat.close(first);
  });

  it("makes one checkout when two windows start the same task number in the same moment", async () => {
    const chat = await project();
    const make = () =>
      prepareBackgroundWorktree({
        workspaceRoot: chat.workspaceRoot,
        sessionId: chat.sessionId,
        taskId: "bg-1",
      });
    const made = await Promise.all([make(), make()]);
    const [winner] = made.flatMap((result) => (result.ok ? [result.worktree] : []));
    cleanups.push(() => rmSync(winner!.path, { recursive: true, force: true }));
    expect(made.filter((result) => !result.ok)).toEqual([
      { ok: false, reason: "worktree_path_exists" },
    ]);
    expect(existsSync(path.join(winner!.path, ".git"))).toBe(true);
    expect(chat.branches()).toContain(winner!.branch);
  });
});

describe("a window that was killed", () => {
  /** A chat whose first window ended without closing: its mark is of a process that is gone. */
  async function killed(end: "running" | "done" | "goes on", withChanges: boolean) {
    const chat = await project();
    const first = await chat.open();
    const { path: checkout } = await first.start();
    if (withChanges) work(checkout);
    if (end !== "running") await first.answer();
    if (end === "goes on") {
      await new Promise((resolve) => setTimeout(resolve, 5)); // its start is told apart from the answer before by the time
      await first.continueBackgroundTask({ id: "bg-1", message: "more", source: "operator" });
    }
    const [name] = chat.markNames(checkout);
    const file = path.join(chat.marks(checkout), name!);
    const mark = { ...JSON.parse(readFileSync(file, "utf8")), pid: endedProcess() };
    cleanups.push(() => void chat.close(first));
    rmSync(file);
    writeFileSync(
      path.join(chat.marks(checkout), `omega-window-${mark.pid}-1`),
      JSON.stringify(mark),
    );
    return { chat, checkout, mark };
  }

  it("leaves an interrupted task's unsaved work where it is, and the next window names it once", async () => {
    const { chat, checkout } = await killed("running", true);
    const next = await chat.open();
    expect(next.tasks.map((task) => task.status)).toEqual(["stale"]);
    const said = await chat.close(next);
    expect(said.split("stays in")).toHaveLength(2);
    expect(said).toContain("(bg-1)");
    expect(existsSync(path.join(checkout, "work.txt"))).toBe(true);
  });

  it("leaves that work also when the next window is stopped while it starts", async () => {
    const { chat, checkout } = await killed("running", true);
    const next = await chat.open();
    await next.shutdown();
    expect(existsSync(path.join(checkout, "work.txt"))).toBe(true);
  });

  it("gives the checkout of a finished task to the next window, which saves its work before it removes it", async () => {
    const { chat, checkout } = await killed("done", true);
    const said = await chat.close(await chat.open());
    const patch = /saved in (\S+) \(bg-1\)/u.exec(said)?.[1];
    expect(readFileSync(patch!, "utf8")).toContain("+mine");
    expect(existsSync(checkout)).toBe(false);
  });

  it("leaves the work of a finished task that was going on again, and the next window can resume it", async () => {
    const { chat, checkout } = await killed("goes on", true);
    const next = await chat.open();
    expect(next.tasks.map((task) => task.status)).toEqual(["stale"]);
    expect(await chat.close(next)).toContain("(bg-1) is not merged and stays in");
    expect(existsSync(path.join(checkout, "work.txt"))).toBe(true);
    const last = await chat.open();
    expect(await last.resumeBackgroundTask("bg-1", true)).toContain('"ok":true');
    expect(last.tasks[0]!.worktree?.path).toBe(checkout);
    await chat.close(last);
  });

  it("does not take a process that has its number now for it", async () => {
    const { chat, checkout, mark } = await killed("done", true);
    const pid = anotherProcess();
    for (const name of chat.markNames(checkout)) rmSync(path.join(chat.marks(checkout), name));
    writeFileSync(
      path.join(chat.marks(checkout), `omega-window-${pid}-1`),
      JSON.stringify({ ...mark, pid, started: "another start" }),
    );
    await chat.close(await chat.open());
    expect(existsSync(checkout)).toBe(
      process.platform !== "linux" && process.platform !== "darwin",
    );
  });
});

describe("what tells that another window has a checkout", () => {
  /** A finished task with changes and no mark of an open window: another window may take care of it. */
  async function finished() {
    const chat = await project();
    const first = await chat.open();
    const { path: checkout } = await first.start();
    work(checkout);
    await first.answer();
    const mine = path.join(chat.marks(checkout), chat.markNames(checkout)[0]!);
    const mark = JSON.parse(readFileSync(mine, "utf8")) as Record<string, unknown>;
    rmSync(mine);
    cleanups.push(() => void chat.close(first));
    const leave = (name: string, text: string, ageMs = 0): void => {
      const file = path.join(chat.marks(checkout), name);
      writeFileSync(file, text);
      const at = (Date.now() - ageMs) / 1000;
      utimesSync(file, at, at);
    };
    /** Another window opens and closes. When git answers too late for its exit, the next one takes care of the checkout. */
    const staysAfterAnotherWindow = async (): Promise<boolean> => {
      for (let window = 0; window < 5 && existsSync(checkout); window += 1) {
        if (!(await chat.close(await chat.open())).includes("stays in")) break;
      }
      return existsSync(checkout);
    };
    return { chat, checkout, mark, leave, staysAfterAnotherWindow };
  }

  it("removes it when nobody has it", async () => {
    const { staysAfterAnotherWindow } = await finished();
    expect(await staysAfterAnotherWindow()).toBe(false);
  });

  it("keeps it for a window of an older version, which leaves no mark, as long as that one is open", async () => {
    const { chat, staysAfterAnotherWindow } = await finished();
    const env = { ...process.env, OMEGA_HOME: chat.home };
    const register = (sessionId: string, pid: number) =>
      registerLiveSession({
        sessionId,
        workspace: chat.workspaceRoot,
        surface: "fullscreen",
        env,
        pid,
      });
    register("another conversation", anotherProcess());
    const older = register(chat.sessionId, anotherProcess());
    expect(await staysAfterAnotherWindow()).toBe(true);
    older.close();
    register(chat.sessionId, endedProcess());
    expect(await staysAfterAnotherWindow()).toBe(false);
  });

  it.runIf(process.platform === "linux")(
    "keeps it for a day for a window in a container or on another machine",
    async () => {
      const { mark, leave, staysAfterAnotherWindow } = await finished();
      const other = JSON.stringify({
        ...mark,
        pid: 1,
        host: "another",
        boot: "another",
        space: "",
      });
      leave("omega-window-1-1", other, DAY - 60_000);
      expect(await staysAfterAnotherWindow()).toBe(true);
      leave("omega-window-1-1", other, DAY + 60_000);
      expect(await staysAfterAnotherWindow()).toBe(false);
    },
  );

  it.runIf(process.platform === "linux")("knows that this machine has started again", async () => {
    const { mark, leave, staysAfterAnotherWindow } = await finished();
    leave(
      "omega-window-1-1",
      JSON.stringify({ ...mark, pid: 1, host: hostname(), boot: "before" }),
    );
    expect(await staysAfterAnotherWindow()).toBe(false);
  });

  it("keeps it when a mark cannot be read", async () => {
    const { chat, checkout, leave, staysAfterAnotherWindow } = await finished();
    leave("omega-window-7-1", '{"pid":');
    expect(await staysAfterAnotherWindow()).toBe(true);
    rmSync(path.join(chat.marks(checkout), "omega-window-7-1"));
    mkdirSync(path.join(chat.marks(checkout), "omega-window-7-1"));
    const next = await chat.open();
    await chat.close(next);
    expect(existsSync(checkout)).toBe(true);
  });

  it("does not follow a .git file that names the folder of another checkout", async () => {
    const chat = await project();
    const first = await chat.open();
    const { path: checkout } = await first.start();
    work(checkout);
    const elsewhere = folder("elsewhere");
    writeFileSync(path.join(checkout, ".git"), `gitdir: ${elsewhere}\n`);
    await first.answer();
    expect(readdirSync(elsewhere)).toEqual([]);
    await chat.close(first);
  });
});

describe("a window that has been open for more than a day", () => {
  it("keeps its checkout when a chat of another project cleans up old ones", async () => {
    const chat = await project();
    const first = await chat.open();
    const { path: checkout } = await first.start(); // clean until now: nothing in it is unsaved
    const old = (Date.now() - DAY * 2) / 1000;
    utimesSync(checkout, old, old);
    const other = await (await project()).open();
    expect(existsSync(checkout)).toBe(true);
    await other.shutdown();

    await chat.close(first);
    utimesSync(checkout, old, old);
    const later = await (await project()).open();
    expect(existsSync(checkout)).toBe(false);
    await later.shutdown();
  });
});

import { execFileSync, execSync } from "node:child_process";
import nodeFs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createOmega,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { formatBackgroundArtifact, formatBackgroundTasks, formatKeptWorkAtExit } from "./background-tasks.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";

// Git summarizing a finished lane's checkout takes real time, and much longer under load. Hold it
// open here so the window a reader can type `/tasks`, then `/task`, into is wide and certain.
const summarizing = vi.hoisted(() => ({ hold: undefined as Promise<void> | undefined, entered: () => {} }));

vi.mock("./background-worktrees.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./background-worktrees.js")>();
  return {
    ...actual,
    summarizeBackgroundWorktree: async (worktree: Parameters<typeof actual.summarizeBackgroundWorktree>[0]) => {
      summarizing.entered();
      await summarizing.hold;
      return actual.summarizeBackgroundWorktree(worktree);
    },
  };
});

class FixtureProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  readonly id = "fixture-provider";

  async generate(_request: ModelRequest): Promise<ModelResponse> {
    return { content: "Added a Usage section." };
  }
}

const workspaces: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  summarizing.hold = undefined;
  summarizing.entered = () => {};
  for (const workspace of workspaces.splice(0)) {
    try {
      for (const line of execFileSync("git", ["-C", workspace, "worktree", "list", "--porcelain"], { encoding: "utf8" }).split("\n")) {
        const checkout = line.startsWith("worktree ") ? line.slice("worktree ".length) : undefined;
        if (checkout !== undefined && existsSync(checkout) && realpathSync(checkout) !== realpathSync(workspace)) {
          execFileSync("git", ["-C", workspace, "worktree", "remove", "--force", checkout]);
        }
      }
    } catch {
      // Best effort: the workspace itself is removed below.
    }
    rmSync(workspace, { recursive: true, force: true });
  }
});

async function coderLaneSummarizing(prepare: (workspace: string) => void = () => {}, print: (text: string) => void = () => {}) {
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-done-artifact-ws-"));
  workspaces.push(workspace);
  execFileSync("git", ["init", "-q", workspace]);
  execFileSync("git", ["-C", workspace, "config", "user.email", "omega-test@example.invalid"]);
  execFileSync("git", ["-C", workspace, "config", "user.name", "Omega Test"]);
  writeFileSync(path.join(workspace, "README.md"), "fixture\n", "utf8");
  execFileSync("git", ["-C", workspace, "add", "README.md"]);
  execFileSync("git", ["-C", workspace, "commit", "-qm", "fixture"]);

  prepare(workspace);

  const provider = new FixtureProvider();
  const memory = new InMemoryMemoryStore();
  const app = createOmega({ providers: [provider], memory });
  const sessionStore = new InMemoryDurableRunStore();
  const agent: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "fixture", model: provider.id, tools: [] };
  const sessionRecord = await sessionStore.create({
    agent,
    input: { input: "", sessionId: "done-artifact-session", workspaceId: "done-artifact-project" },
    metadata: { chatSessionId: "done-artifact-session", projectId: "done-artifact-project" },
  });
  const start = async (record = sessionRecord) => createChatBackgroundRuntime({
    browserOriginPolicy: browserOriginPolicyFromConfig({}),
    app,
    provider,
    memory,
    tools: [],
    io: { stdout: { write: (text: string) => { print(text); return true; } } },
    isTty: false,
    json: false,
    sessionStore,
    sessionRecord: record,
    sessionId: "done-artifact-session",
    projectId: "done-artifact-project",
    workspaceRoot: workspace,
    getAgentSpec: () => agent,
    getHistory: () => [],
    approvedCommandPrefixes: () => [],
    sleep: async () => {},
    subagents: [{ id: "coder", name: "Coder", scope: "all", instructions: "Write docs." }],
  });

  const runtime = await start();

  let release!: () => void;
  summarizing.hold = new Promise<void>((resolve) => (release = resolve));
  const entered = new Promise<void>((resolve) => (summarizing.entered = resolve));
  const started = await runtime.startBackgroundTaskFromTool({ agentId: "coder", task: "add a Usage section" });
  expect(started).toMatchObject({ ok: true, id: "bg-1" });
  // The model has answered; the lane is now summarizing its checkout.
  await entered;
  const startAgain = async () => start((await sessionStore.get(sessionRecord.id))!);
  return { runtime, release, lane: runtime.tasks[0]!, startAgain };
}

describe("chat background runtime: a lane is done only once its artifact exists", () => {
  it("keeps the lane running while git summarizes its worktree, then reports done with the artifact", async () => {
    const { runtime, release, lane } = await coderLaneSummarizing();

    // What `/tasks` and `/task bg-1` print in this window: still running, never done-without-artifact.
    expect(lane.status).toBe("running");
    expect(lane.artifact).toBeUndefined();
    expect(JSON.parse(formatBackgroundArtifact(lane, true))).toMatchObject({ task: { ok: false, reason: "running" } });

    release();
    await Promise.allSettled(runtime.tasks.map((task) => task.promise));
    expect(lane.status).toBe("done");
    expect(lane.artifact).toMatchObject({ taskId: "bg-1", result: "Added a Usage section." });
    expect(JSON.parse(formatBackgroundArtifact(lane, true))).toMatchObject({ task: { ok: true, id: "bg-1" } });
  });

  it("a cancel that lands while the lane summarizes its worktree stays cancelled", async () => {
    const { runtime, release, lane } = await coderLaneSummarizing();

    const cancelled = await runtime.cancelBackgroundTask("bg-1", true);
    expect(JSON.parse(cancelled)).toMatchObject({ cancelTask: { ok: true } });
    release();
    await Promise.allSettled(runtime.tasks.map((task) => task.promise));

    expect(lane.status).toBe("cancelled");
    expect(lane.artifact).toBeUndefined();
    expect(lane.error).toBe("cancelled by operator");
  });
});

describe("chat background runtime: a lane's checkout is removed only when the lane changed nothing", () => {
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", ["-C", cwd, "-c", "protocol.file.allow=always", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const folder = (): string => {
    const made = mkdtempSync(path.join(tmpdir(), "omega-done-artifact-"));
    workspaces.push(made);
    return made;
  };
  const writeNew = (checkout: string): void => writeFileSync(path.join(checkout, "new.txt"), "work\n");
  const commitNew = (checkout: string): void => {
    writeNew(checkout);
    git(checkout, "add", "-A");
    git(checkout, "commit", "-qm", "the lane's work");
  };
  /** Git as it is, but `command` gets no answer. */
  const withoutAnswerTo = (command: string): void => {
    const bin = folder();
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase " $* " in *" ${command} "*) exit 128;; esac\nexec '${real}' "$@"\n`);
    chmodSync(path.join(bin, "git"), 0o755);
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  };
  /** A submodule whose changes git is told not to show. */
  const withQuietSubmodule = (workspace: string): void => {
    const source = folder();
    git(source, "init", "-q");
    writeFileSync(path.join(source, "lib.txt"), "lib\n");
    git(source, "add", "-A");
    git(source, "commit", "-qm", "lib");
    git(workspace, "submodule", "add", "-q", source, "lib");
    git(workspace, "config", "-f", ".gitmodules", "submodule.lib.ignore", "all");
    git(workspace, "add", "-A");
    git(workspace, "commit", "-qm", "lib");
  };
  const changeSubmodule = (checkout: string): void => {
    git(checkout, "submodule", "update", "--init", "-q");
    writeFileSync(path.join(checkout, "lib", "lib.txt"), "more work\n");
  };

  it("removes the checkout and the branch of a lane that changed nothing", async () => {
    const { runtime, release, lane } = await coderLaneSummarizing();
    const { path: checkout, branch } = lane.worktree!;
    release();
    await Promise.allSettled(runtime.tasks.map((task) => task.promise));
    expect({ checkout: existsSync(checkout), record: lane.worktree, status: lane.artifact?.worktree?.status }).toEqual({ checkout: false, record: undefined, status: "" });
    expect(git(workspaces[0]!, "branch", "--list", branch)).toBe("");
  });

  it.skipIf(process.platform === "win32").each<[string, string, (checkout: string) => void, ((workspace: string) => void)?]>([
    ["git status gets no answer", "git could not say what this lane changed", (checkout) => { writeNew(checkout); withoutAnswerTo("status"); }],
    ["the lane's index is broken", "git could not say what this lane changed", (checkout) => { writeNew(checkout); writeFileSync(path.join(git(checkout, "rev-parse", "--absolute-git-dir"), "index"), "broken"); }],
    ["the lane committed its work", "committed in the lane: ", commitNew],
    ["the lane changed a submodule that git is told not to look at", "m lib", changeSubmodule, withQuietSubmodule],
  ])("keeps it and says where it is when %s", async (_when, said, change, prepare) => {
    const { runtime, release, lane } = await coderLaneSummarizing(prepare);
    const checkout = lane.worktree!.path;
    change(checkout);
    release();
    await Promise.allSettled(runtime.tasks.map((task) => task.promise));
    expect(lane.status).toBe("done");
    expect(existsSync(checkout)).toBe(true);
    const shown = formatBackgroundArtifact(lane, false);
    expect(shown).toContain(`worktree  : ${checkout}`);
    expect(shown).toMatch(new RegExp(`status    : .*${said}`, "u"));
  });

  it("keeps the checkout and the branch of a cancelled lane that committed its work", async () => {
    const { runtime, release, lane } = await coderLaneSummarizing();
    const { path: checkout, branch } = lane.worktree!;
    commitNew(checkout);
    await runtime.cancelBackgroundTask("bg-1", true);
    release();
    await Promise.allSettled(runtime.tasks.map((task) => task.promise));
    expect(existsSync(checkout)).toBe(true);
    expect(git(workspaces[0]!, "show", `${branch}:new.txt`)).toBe("work");
  });

  it.each([
    ["", ""],
    [" with diff.submodule set to log", "diff.submodule=log"],
    [" with diff.submodule set to diff", "diff.submodule=diff"],
    [" with colors always on", "color.ui=always"],
  ])("keeps the checkout of a cancelled lane that changed a submodule, which no patch can hold%s", async (_with, setting) => {
    const { runtime, release, lane } = await coderLaneSummarizing((workspace) => {
      withQuietSubmodule(workspace);
      if (setting !== "") git(workspace, "config", ...setting.split("="));
    });
    const checkout = lane.worktree!.path;
    changeSubmodule(checkout);
    await runtime.cancelBackgroundTask("bg-1", true);
    release();
    await Promise.allSettled(runtime.tasks.map((task) => task.promise));
    expect(existsSync(checkout)).toBe(true);
    expect(lane.worktree?.path).toBe(checkout);
  }, 20_000); // many real git starts, which are slow on Windows

  it.skipIf(process.platform === "win32")("saves what a cancelled lane wrote, not what a text converter shows of it", async () => {
    const { runtime, release, lane } = await coderLaneSummarizing((workspace) => {
      writeFileSync(path.join(workspace, ".gitattributes"), "*.dat diff=short\n");
      writeFileSync(path.join(workspace, "a.dat"), "one\n");
      git(workspace, "add", "-A");
      git(workspace, "commit", "-qm", "data");
      git(workspace, "config", "diff.short.textconv", "head -c 1");
    });
    writeFileSync(path.join(lane.worktree!.path, "a.dat"), "one more\n");
    await runtime.cancelBackgroundTask("bg-1", true);
    release();
    await Promise.allSettled(runtime.tasks.map((task) => task.promise));
    expect(lane.recoveryPatch?.bytes).toBeGreaterThan(0);
    expect(readFileSync(lane.recoveryPatch!.path, "utf8")).toContain("+one more\n");
  });

  // Every Omega that starts sweeps the checkouts under the temp folder: these tests have their own.
  let temporary = "";
  beforeEach(() => {
    temporary = mkdtempSync(path.join(tmpdir(), "omega-done-artifact-tmp-"));
    vi.stubEnv("TMPDIR", temporary);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(temporary, { recursive: true, force: true });
  });

  const commitOffTheBranch = (checkout: string): void => {
    const branch = git(checkout, "branch", "--show-current");
    git(checkout, "checkout", "-q", "--detach");
    commitNew(checkout);
    git(checkout, "checkout", "-q", branch);
  };
  const work: [string, string, (checkout: string) => void, ((workspace: string) => void)?][] = [
    ["a commit", "it holds commits that are in no other branch", commitNew],
    ["a commit made off its branch", "it holds commits that are in no other branch", commitOffTheBranch],
    ["a changed submodule", "it holds a changed submodule or a repository of its own", changeSubmodule, withQuietSubmodule],
    ["a repository of its own", "its changes could not be saved as a patch", (checkout) => { git(checkout, "init", "-q", "inner"); writeNew(path.join(checkout, "inner")); }],
    ["a change git was told not to look at", "it holds files that git was told not to look at", (checkout) => { git(checkout, "update-index", "--skip-worktree", "README.md"); writeFileSync(path.join(checkout, "README.md"), "work"); }],
    ["files that a stopped rebase has put aside", "a rebase or merge in it has not ended", (checkout) => {
      writeFileSync(path.join(checkout, "README.md"), "work");
      execFileSync("git", ["-C", checkout, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "rebase", "-q", "-i", "--autostash", "HEAD"], { stdio: "ignore", env: { ...process.env, GIT_SEQUENCE_EDITOR: "echo break >" } });
      expect(git(checkout, "status", "--porcelain")).toBe("");
    }],
    ["a broken index", "its changes could not be saved as a patch", (checkout) => { writeNew(checkout); writeFileSync(path.join(git(checkout, "rev-parse", "--absolute-git-dir"), "index"), "broken"); }],
    ["a file that a filter changes", "its changes could not be saved as a patch", (checkout) => { writeFileSync(path.join(checkout, ".gitattributes"), "*.txt filter=short\n"); git(checkout, "config", "filter.short.clean", "head -c 1"); writeNew(checkout); }],
    ["more than a patch may hold", "its changes could not be saved as a patch", (checkout) => { writeNew(checkout); truncateSync(path.join(checkout, "new.txt"), 65 * 1024 * 1024); }],
    ["a staged file that was deleted", "it holds a staged file that is no longer in the folder", (checkout) => { writeNew(checkout); git(checkout, "add", "-A"); rmSync(path.join(checkout, "new.txt")); }],
  ];
  /** The lane has finished: its checkout holds the work and is on the record. */
  const finished = async (change: (checkout: string) => void, prepare?: (workspace: string) => void, print?: (text: string) => void) => {
    const started = await coderLaneSummarizing(prepare, print);
    const checkout = started.lane.worktree!.path;
    change(checkout);
    started.release();
    await Promise.allSettled(started.runtime.tasks.map((task) => task.promise));
    return { ...started, checkout };
  };
  const stderrOf = async (run: () => Promise<unknown>): Promise<string> => {
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await run();
      return spy.mock.calls.map(([text]) => String(text)).join("");
    } finally {
      spy.mockRestore();
    }
  };

  /** What a person can copy to remove a kept checkout. Windows paths are always quoted. */
  const removal = (checkout: string): string => {
    const quote = process.platform === "win32" ? '"' : "";
    return `git -C ${quote}${realpathSync(workspaces[0]!)}${quote} worktree remove --force ${quote}${checkout}${quote}`;
  };

  it("names no git command for a checkout that git no longer knows", async () => {
    const { runtime, checkout } = await finished(commitNew);
    rmSync(path.join(checkout, ".git"));
    expect(formatBackgroundTasks(runtime.tasks, false)).toContain(`checkout: ${checkout} (remove it: delete that folder)`);
  });

  describe("the command to remove a checkout whose .git file names another project", () => {
    const shown = async (project: string): Promise<{ readonly command: string; readonly checkout: string }> => {
      const { runtime, checkout } = await finished(commitNew);
      rmSync(path.join(checkout, ".git")); // git hides it on Windows, and a hidden file cannot be opened to write
      writeFileSync(path.join(checkout, ".git"), `gitdir: ${project}/.git/worktrees/bg-1\n`);
      const command = /\(remove it: (.*)\)$/mu.exec(formatBackgroundTasks(runtime.tasks, false))![1]!;
      return { command, checkout };
    };
    const platform = process.platform;
    afterEach(() => { Object.defineProperty(process, "platform", { value: platform }); });

    it.skipIf(platform === "win32").each(["it's", "a b", '"a"', "$(touch x)", "`touch x`", "a;b&c", "-dash"])("is read by a shell as the plain path of %j", async (name) => {
      const { command, checkout } = await shown(`/p/${name}`);
      const read = execSync(command.replace(/^git/u, "printf '%s\\n'"), { encoding: "utf8" });
      expect(read.split("\n").slice(0, -1)).toEqual(["-C", `/p/${name}`, "worktree", "remove", "--force", checkout]);
    });

    it("never starts the path with a dash", async () => {
      const { command, checkout } = await shown("-dash");
      expect(command).toContain(path.join(checkout, "-dash"));
    });

    it.each(["a\nb", "a\u001b[2Jb", "a\u202eb"])("is not printed for %j", async (name) => {
      expect((await shown(`/p/${name}`)).command).toBe("delete that folder");
    });

    it.each([["a b", true], ["it's", true], ["$(touch x)", false], ["`touch x`", false], ['"a"', false], ["%PATH%", false], ["a\u201cb", false], ["a\u201db", false], ["a\u201eb", false]])("on Windows %j is printed in double quotes: %s", async (name, safe) => {
      const { runtime, checkout } = await finished(commitNew);
      rmSync(path.join(checkout, ".git"));
      writeFileSync(path.join(checkout, ".git"), `gitdir: /p/${name}/.git/worktrees/bg-1\n`);
      Object.defineProperty(process, "platform", { value: "win32" });
      const tasks = formatBackgroundTasks(runtime.tasks, false);
      expect(tasks).toContain(safe ? `(remove it: git -C "${path.resolve(`/p/${name}`)}" worktree remove --force ` : "(remove it: delete that folder)");
    });

    it.each(["//server/share", "\\\\server\\share"])("on Windows is not printed for %s", async (project) => {
      const { runtime, checkout } = await finished(commitNew);
      rmSync(path.join(checkout, ".git"));
      writeFileSync(path.join(checkout, ".git"), `gitdir: ${project}/.git/worktrees/bg-1\n`);
      Object.defineProperty(process, "platform", { value: "win32" });
      expect(formatBackgroundTasks(runtime.tasks, false)).toContain("(remove it: delete that folder)");
    });
  });

  it.each(work)("a cancel keeps a checkout with %s, and says why, where and how to remove it", async (_what, why, change, prepare) => {
    const { runtime, release, lane } = await coderLaneSummarizing(prepare);
    const checkout = lane.worktree!.path;
    change(checkout);
    const said = await runtime.cancelBackgroundTask("bg-1", false);
    release();
    await Promise.allSettled(runtime.tasks.map((task) => task.promise));
    expect(existsSync(checkout)).toBe(true);
    expect(said).toContain(`kept     : ${checkout}: ${why}`);
    const remove = removal(checkout);
    expect(said).toContain(`remove   : ${remove}\n`);
    expect(formatBackgroundArtifact(lane, false)).toContain(`its checkout is still there: ${checkout}`);
    expect(formatBackgroundTasks(runtime.tasks, false)).toContain(`checkout: ${checkout} (remove it: ${remove})`);
    execSync(remove, { cwd: tmpdir(), stdio: "ignore" });
    expect(existsSync(checkout)).toBe(false);
  });

  it.each(work)("leaving the chat keeps a finished lane's checkout with %s, and one line says where it is", async (_what, _why, change, prepare) => {
    const { runtime, checkout, startAgain } = await finished(change, prepare);
    const said = await stderrOf(() => runtime.shutdown());
    expect(existsSync(checkout)).toBe(true);
    expect(said).toMatch(/ bg-1: (?:its|it|git|a rebase) [^.]+\. To see or merge it/u);
    expect(said.replace(/ bg-1: [^.]+\./u, "")).toBe(`omega chat: work of a background lane (bg-1) is not merged and stays in ${checkout}. To see or merge it: omega chat --session done-artifact-session, then /tasks.\n`);
    const next = await startAgain();
    expect(next.tasks[0]).toMatchObject({ id: "bg-1", status: "done", worktree: { path: checkout } });
  });

  it("leaving the chat removes the checkout and the branch of a lane that changed nothing, without a word", async () => {
    const { runtime, release, lane } = await coderLaneSummarizing();
    const { path: checkout, branch } = lane.worktree!;
    const said = await stderrOf(async () => { const left = runtime.shutdown(); release(); await left; });
    expect({ checkout: existsSync(checkout), branch: git(workspaces[0]!, "branch", "--list", branch), said }).toEqual({ checkout: false, branch: "", said: "" });
  });

  it.skipIf(process.platform === "win32")("the printed command removes a checkout whatever its path holds", async () => {
    const { runtime, lane } = await finished(commitNew);
    const odd = path.join(path.dirname(lane.worktree!.path), "it's $HOME `x` \"a\"");
    git(workspaces[0]!, "worktree", "move", lane.worktree!.path, odd);
    lane.worktree = { ...lane.worktree!, path: odd };
    const command = /\(remove it: (.*)\)/u.exec(formatBackgroundTasks(runtime.tasks, false))![1]!;
    execFileSync("sh", ["-c", command], { cwd: tmpdir(), stdio: "pipe" });
    expect(existsSync(odd)).toBe(false);
  });

  it("leaving the chat does not name a kept checkout that the person has removed", async () => {
    const { runtime, release, lane } = await coderLaneSummarizing();
    commitNew(lane.worktree!.path);
    await runtime.cancelBackgroundTask("bg-1", false);
    release();
    await Promise.allSettled(runtime.tasks.map((task) => task.promise));
    git(workspaces[0]!, "worktree", "remove", "--force", lane.worktree!.path);
    expect(await stderrOf(() => runtime.reportKeptWork())).toBe("");
  });

  it.skipIf(process.platform === "win32")("an exit keeps and names a lane that git does not answer for, and ends that git call", async () => {
    const { runtime, checkout } = await finished(commitNew);
    const bin = folder();
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase " $* " in *" status "*) echo $$ > "${bin}/pid"; exec sleep 30;; esac\nexec "${real}" "$@"\n`);
    chmodSync(path.join(bin, "git"), 0o755);
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    expect(await stderrOf(() => runtime.reportKeptWork())).toContain(checkout);
    const pid = Number(readFileSync(path.join(bin, "pid"), "utf8"));
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5_000 });
    expect(existsSync(checkout)).toBe(true);
  });

  const makeOld = (checkout: string): void => { const old = new Date(Date.now() - 48 * 3_600_000); utimesSync(checkout, old, old); };

  it.each(work)("the start-up sweep keeps an old checkout with %s, and names it once", async (_what, _why, change, prepare) => {
    let printed = "";
    const { checkout, startAgain } = await finished(change, prepare, (text) => { printed += text; });
    makeOld(checkout);
    await startAgain();
    expect(existsSync(checkout)).toBe(true);
    expect(printed).toContain(`kept 1 old lane checkout with work that is saved nowhere else. To remove it: ${removal(checkout)}`);
  });

  const ignoring = (workspace: string): void => { writeFileSync(path.join(workspace, ".gitignore"), "*.log\n"); git(workspace, "add", "-A"); git(workspace, "commit", "-qm", "ignore"); };

  it("a cancel names the patch it saved and the ignored files that no patch holds", async () => {
    const { runtime, release, lane } = await coderLaneSummarizing(ignoring);
    const checkout = lane.worktree!.path;
    writeNew(checkout);
    writeFileSync(path.join(checkout, "run.log"), "log");
    const said = await runtime.cancelBackgroundTask("bg-1", false);
    release();
    await Promise.allSettled(runtime.tasks.map((task) => task.promise));
    expect(existsSync(checkout)).toBe(false);
    expect(said).toContain(`saved    : ${lane.recoveryPatch!.path} (to take it: git apply <patch>)`);
    expect(said).toContain("not saved: run.log (ignored by git, removed with the worktree)");
    expect(readFileSync(lane.recoveryPatch!.path, "utf8")).toMatch(/^Ignored by git, so not in this patch: run\.log\n\ndiff --git /u);
    git(workspaces[0]!, "apply", lane.recoveryPatch!.path);
    expect(readFileSync(path.join(workspaces[0]!, "new.txt"), "utf8")).toMatch(/^work\r?\n$/u);
  });

  it("leaving the chat names the patch that holds a finished lane's files, with what changed after an earlier patch", async () => {
    const { checkout, runtime: next } = await finished(writeNew);
    await vi.waitFor(() => expect(next.tasks[0]!.recoveryPatch).toBeDefined(), { timeout: 10_000 });
    const earlier = next.tasks[0]!.recoveryPatch!.path;
    writeFileSync(path.join(checkout, "later.txt"), "later\n");
    const said = await stderrOf(() => next.shutdown());
    const { path: patch } = next.tasks[0]!.recoveryPatch!;
    expect(patch).not.toBe(earlier);
    expect(existsSync(checkout)).toBe(false);
    expect(readFileSync(patch, "utf8")).toContain("+later\n");
    expect(said).toBe(`omega chat: work that is not merged is saved in ${patch} (bg-1). To take it: git apply <patch>.\n`);
  });

  describe.skipIf(process.platform === "win32")("an exit that git holds up", () => {
    /** A finished lane, and a git that takes `seconds` for each call from here on. One that fits the shell pattern `held` takes half a second more and says that it has begun. */
    const slowed = async (seconds: number, held = "nothing") => {
      const lane = await finished(writeNew);
      await vi.waitFor(() => expect(lane.lane.recoveryPatch).toBeDefined(), { timeout: 10_000 });
      const bin = folder();
      const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
      writeFileSync(path.join(bin, "git"), `#!/bin/sh\nsleep ${seconds}\ncase "$*" in ${held}) touch '${path.join(lane.checkout, "..", "begun")}'; sleep 0.5;; esac\nexec '${real}' "$@"\n`);
      chmodSync(path.join(bin, "git"), 0o755);
      vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
      return lane;
    };
    /** What is written straight to stderr while `during` runs. */
    const written = async (during: () => Promise<unknown>): Promise<string> => {
      const write = vi.spyOn(nodeFs, "writeSync").mockImplementation((_, text) => String(text).length);
      syncBuiltinESMExports();
      try {
        await during();
        return write.mock.calls.filter(([to]) => to === 2).map(([, text]) => String(text)).join("");
      } finally {
        write.mockRestore();
        syncBuiltinESMExports();
      }
    };
    /** Starts the exit as Windows does; the platform is only asked for at the start. */
    const onWindows = <T>(start: () => T): T => {
      const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
      try { return start(); } finally { platform.mockRestore(); }
    };

    it("names the lane when the process ends before git has answered", async () => {
      const { runtime, checkout } = await slowed(0.4);
      const before = process.listeners("exit");
      let exit: Promise<void> | undefined;
      const said = await written(async () => {
        exit = runtime.shutdown();
        await vi.waitFor(() => expect(process.listeners("exit").length).toBeGreaterThan(before.length));
        for (const end of process.listeners("exit").filter((listener) => !before.includes(listener) && listener.name === "nameLanesLeft")) end(0);
        runtime.nameLanesLeft(); // only once
      });
      expect(said.match(/work of a background lane \(bg-1\) is not merged and stays in .*?\. /gu)).toEqual([`work of a background lane (bg-1) is not merged and stays in ${checkout}. `]);
      await stderrOf(() => exit!);
    }, 30_000);

    it("names the lane when the process ends before its checkout is removed", async () => {
      const { runtime, checkout } = await slowed(0.03);
      let exit: Promise<void> | undefined;
      const said = await written(async () => {
        const line = await stderrOf(async () => { exit = runtime.shutdown(); await vi.waitFor(() => expect(process.stderr.write).toHaveBeenCalled(), { timeout: 5_000, interval: 5 }); });
        expect(line).toContain("is saved in");
        runtime.nameLanesLeft();
      });
      expect(said).toContain(`(bg-1) is not merged and stays in ${checkout}.`);
      await exit;
    }, 30_000);

    it("calls no patch whole when the process ends before git has said what else the checkout holds", async () => {
      const { runtime, lane, checkout } = await slowed(0, '*rev-list*');
      git(checkout, "checkout", "-q", "--detach");
      writeFileSync(path.join(checkout, "later.txt"), "later\n");
      git(checkout, "add", "-A");
      git(checkout, "commit", "-qm", "on no branch");
      const begun = path.join(checkout, "..", "begun");
      rmSync(begun, { force: true });
      let exit: Promise<string> | undefined;
      const said = await written(async () => {
        exit = stderrOf(() => runtime.shutdown());
        await vi.waitFor(() => expect(existsSync(begun)).toBe(true), { timeout: 10_000, interval: 5 });
        await new Promise((resolve) => { setTimeout(resolve, 200); });
        runtime.nameLanesLeft();
      });
      expect(said).toContain(`stays in ${checkout}. bg-1: it was not checked whether a patch holds all of it. An older or incomplete patch, which may not hold everything that is there: ${lane.recoveryPatch!.path} (bg-1).`);
      expect(await exit).toMatch(/ bg-1: (?:it holds commits|git did not say in time)/u);
      expect(existsSync(checkout)).toBe(true);
    }, 30_000);

    it("names a lane whose checkout cannot be removed", async () => {
      const { runtime, checkout } = await slowed(0);
      chmodSync(path.dirname(checkout), 0o555);
      try {
        expect(await written(() => stderrOf(() => runtime.shutdown()))).toContain(`(bg-1) is not merged and stays in ${checkout}.`);
      } finally {
        chmodSync(path.dirname(checkout), 0o755);
      }
      expect(existsSync(checkout)).toBe(true);
    }, 30_000);

    it("leaves at once at a second Ctrl-C, and leaves no listener behind", async () => {
      const { runtime } = await slowed(0.1);
      const listening = (): number[] => [process.listenerCount("SIGINT"), process.listeners("exit").filter((end) => end.name === "nameLanesLeft").length];
      const before = listening();
      const ended = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
      const exit = stderrOf(() => runtime.shutdown());
      expect(process.listenerCount("SIGINT")).toBe(before[0]! + 1);
      process.listeners("SIGINT").at(-1)!("SIGINT");
      expect(ended).toHaveBeenCalledWith(130);
      await exit;
      expect(listening()).toEqual(before);
    }, 30_000);

    it("names every lane when the process ends as soon as an exit has begun", async () => {
      const { runtime, checkout } = await slowed(0.05);
      const said = await written(async () => {
        const exit = stderrOf(() => runtime.shutdown());
        for (const end of process.listeners("exit").filter((listener) => listener.name === "nameLanesLeft")) end(0);
        await exit;
      });
      expect(said).toContain(`(bg-1) is not merged and stays in ${checkout}.`);
    }, 30_000);

    it("names the lane while git only prepares the removal", async () => {
      // The call in the project's own folder, not in the checkout.
      const { runtime, checkout } = await slowed(0.01, '*omega-done-artifact-ws-*"rev-parse --show-toplevel"');
      const begun = path.join(checkout, "..", "begun");
      let exit: Promise<void> | undefined;
      const said = await written(async () => {
        await stderrOf(async () => { exit = runtime.shutdown(); await vi.waitFor(() => expect(process.stderr.write).toHaveBeenCalled(), { timeout: 5_000, interval: 1 }); });
        rmSync(begun, { force: true }); // the first look asks there too
        await vi.waitFor(() => expect(existsSync(begun)).toBe(true), { timeout: 10_000, interval: 5 });
        runtime.nameLanesLeft();
      });
      expect(said).toContain(`(bg-1) is not merged and stays in ${checkout}.`);
      await exit;
    }, 30_000);

    it("does not say that a lane stays when git is removing its checkout", async () => {
      const { runtime, checkout } = await slowed(0.01, '*" worktree prune"*');
      let exit: Promise<string> | undefined;
      const said = await written(async () => {
        exit = stderrOf(() => runtime.shutdown());
        await vi.waitFor(() => expect(existsSync(path.join(checkout, "..", "begun"))).toBe(true), { timeout: 10_000, interval: 5 });
        runtime.nameLanesLeft();
      });
      expect(said).toBe("");
      expect(await exit).toContain("is saved in");
      expect(existsSync(checkout)).toBe(false);
    }, 30_000);

    it("waits longer on Windows, and only with a finished lane", async () => {
      const slow = await slowed(0.08);
      expect(slow.runtime.exitLimitMs()).toBeUndefined();
      await stderrOf(() => onWindows(() => slow.runtime.shutdown()));
      expect(slow.runtime.exitLimitMs()).toBe(3_000);
      expect(existsSync(slow.checkout)).toBe(false); // more than a second of git
    }, 30_000);

    it("waits longer on Windows for a lane whose last answer is being saved", async () => {
      const { runtime, release, lane } = await coderLaneSummarizing();
      expect(lane).toMatchObject({ status: "running", answered: true });
      runtime.detachForExit();
      const exit = stderrOf(() => onWindows(() => runtime.shutdown()));
      expect(runtime.exitLimitMs()).toBe(3_000);
      release();
      await exit;
    }, 30_000);

    it("waits as long as before without a finished lane", async () => {
      const { runtime, release } = await coderLaneSummarizing(() => {});
      const exit = stderrOf(() => onWindows(() => runtime.shutdown()));
      release();
      await exit;
      expect(runtime.exitLimitMs()).toBeUndefined();
    }, 30_000);
  });

  it.skipIf(process.platform === "win32")("leaves no temporary folder when the patch from before cannot be applied", async () => {
    const { runtime, lane, checkout } = await finished(writeNew);
    await vi.waitFor(() => expect(lane.recoveryPatch).toBeDefined(), { timeout: 10_000 });
    writeFileSync(path.join(checkout, "later.txt"), "later\n");
    writeFileSync(lane.recoveryPatch!.path, "not a patch\n");
    const bin = folder();
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    // The new patch is still being tried when git has refused the old one, and git makes the folders it needs.
    writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase "$*" in *" apply "*omega-lane-patch-*) sleep 0.3; mkdir -p "$GIT_OBJECT_DIRECTORY";; esac\nexec '${real}' "$@"\n`);
    chmodSync(path.join(bin, "git"), 0o755);
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
    await stderrOf(() => runtime.shutdown());
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(existsSync(checkout)).toBe(true);
    expect(readdirSync(tmpdir()).filter((name) => name.startsWith("omega-lane-patch-"))).toEqual([]);
  }, 20_000);

  it("saves a patch of every lane when three end at the same moment", async () => {
    const { runtime, release } = await coderLaneSummarizing();
    for (const task of ["second", "third"]) expect(await runtime.startBackgroundTaskFromTool({ agentId: "coder", task })).toMatchObject({ ok: true });
    for (const { worktree } of runtime.tasks) writeNew(worktree!.path);
    release();
    await Promise.allSettled(runtime.tasks.map((task) => task.promise));
    await vi.waitFor(() => expect(runtime.tasks.map((task) => task.recoveryPatch?.files)).toEqual([1, 1, 1]), { timeout: 15_000 });
  }, 30_000);

  it.skipIf(process.platform === "win32")("leaving the chat asks git at the same time what needs no earlier answer", async () => {
    const { runtime, lane, checkout } = await finished(writeNew);
    await vi.waitFor(() => expect(lane.recoveryPatch).toBeDefined(), { timeout: 10_000 });
    writeFileSync(path.join(checkout, "later.txt"), "later\n");
    const bin = folder();
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    // Each of these calls waits up to 5 s for another one of its kind, and an exit has a second.
    writeFileSync(path.join(bin, "git"), `#!/bin/sh
case "$*" in
  *" add --all"*|*" read-tree "*) pair='${bin}/files' ;;
  *" --raw "*|*" diff-tree -p "*) pair='${bin}/trees' ;;
  *" check-attr "*|*" apply "*) pair='${bin}/patches' ;;
  *" --ignore-missing "*|*" ls-files -v "*) pair='${bin}/checks' ;;
  *) exec '${real}' "$@" ;;
esac
echo >> "$pair"
tries=0
while [ "$(wc -l < "$pair")" -lt 2 ] && [ $tries -lt 500 ]; do sleep 0.01; tries=$((tries + 1)); done
exec '${real}' "$@"
`);
    chmodSync(path.join(bin, "git"), 0o755);
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
    await stderrOf(() => runtime.shutdown());
    expect(existsSync(checkout)).toBe(false);
  }, 20_000);

  it.skipIf(process.platform === "win32")("leaving the chat reads the settings and the index of a lane once for each look at it", async () => {
    const { runtime, lane, checkout } = await finished(writeNew);
    await vi.waitFor(() => expect(lane.recoveryPatch).toBeDefined(), { timeout: 10_000 });
    writeFileSync(path.join(checkout, "later.txt"), "later\n");
    const bin = folder();
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    writeFileSync(path.join(bin, "git"), `#!/bin/sh\necho "$*" >> '${bin}/calls'\nexec '${real}' "$@"\n`);
    chmodSync(path.join(bin, "git"), 0o755);
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
    await stderrOf(() => runtime.shutdown());
    expect(existsSync(checkout)).toBe(false);
    const calls = readFileSync(path.join(bin, "calls"), "utf8").split("\n");
    const about = (folder: string, what: RegExp): number => calls.filter((call) => call.startsWith(`-C ${folder} `) && what.test(call)).length;
    // An exit has a second for the first look; the second one comes just before the removal.
    expect([about(checkout, / config .*--list$/u), about(checkout, / ls-files --stage /u)]).toEqual([2, 2]);
    expect(calls.filter((call) => / config .*--list$/u.test(call))).toHaveLength(3); // and the removal
  });

  const patches = (): string[] => readdirSync(path.join(workspaces[0]!, ".omega", "background-recovery"));

  it.skipIf(process.platform === "win32").each([
    ["commits on no branch", "it holds commits that are in no other branch", (checkout: string) => { git(checkout, "checkout", "-q", "--detach"); commitNew(checkout); }],
    ["a change git was told not to see", "it holds files that git was told not to look at", (checkout: string) => { writeNew(checkout); git(checkout, "update-index", "--assume-unchanged", "README.md"); writeFileSync(path.join(checkout, "README.md"), "unseen\n"); }],
    ["what git cannot say", "git cannot say what it holds", (checkout: string) => { writeNew(checkout); withoutAnswerTo("status"); }],
  ])("leaving the chat says why a checkout with %s stays, and that its patch may lack some of it", async (_what, why, change) => {
    const { runtime, lane, checkout } = await finished(writeNew);
    await vi.waitFor(() => expect(lane.recoveryPatch).toBeDefined(), { timeout: 10_000 });
    change(checkout);
    const said = await stderrOf(() => runtime.shutdown());
    expect(existsSync(checkout)).toBe(true);
    expect(said).toContain(`stays in ${checkout}. bg-1: ${why}. An older or incomplete patch, which may not hold everything that is there: ${lane.recoveryPatch!.path} (bg-1).`);
    expect(said).not.toContain("made of its files");
    expect(patches()).toContain(path.basename(lane.recoveryPatch!.path));
  });

  it.skipIf(process.platform === "win32").each(["full-screen", "line"])("leaving the %s chat calls a patch old that was not compared with the checkout", async (chat) => {
    const { runtime, lane, checkout } = await finished(writeNew);
    await vi.waitFor(() => expect(lane.recoveryPatch).toBeDefined(), { timeout: 10_000 });
    writeFileSync(path.join(checkout, "later.txt"), "later\n");
    withoutAnswerTo("add");
    const said = await stderrOf(() => chat === "line" ? runtime.reportKeptWork() : runtime.shutdown());
    expect(said).toContain(`stays in ${checkout}. bg-1: ${chat === "line" ? "it holds changes that are saved nowhere else" : "its changes could not be saved as a patch"}. An older or incomplete patch, which may not hold everything that is there: ${lane.recoveryPatch!.path} (bg-1).`);
    expect(said).not.toContain("made of its files");
    expect(readFileSync(lane.recoveryPatch!.path, "utf8")).not.toContain("later");
  });

  it.skipIf(process.platform === "win32")("no patch is written after the line at exit", async () => {
    const { runtime, lane, checkout } = await finished(writeNew);
    await vi.waitFor(() => expect(lane.recoveryPatch).toBeDefined(), { timeout: 10_000 });
    writeFileSync(path.join(checkout, "later.txt"), "later\n");
    const bin = folder();
    const real = execSync("command -v git", { encoding: "utf8" }).trim();
    writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase " $* " in *" apply "*) sleep 1.5;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    expect(await stderrOf(() => runtime.shutdown())).toContain(`${lane.recoveryPatch!.path} (bg-1)`);
    await vi.waitFor(() => expect(readdirSync(temporary).filter((name) => name.startsWith("omega-lane-patch-"))).toEqual([]), { timeout: 10_000 });
    expect(patches()).toEqual([path.basename(lane.recoveryPatch!.path)]);
  }, 30_000);

  it.each([
    ["", []],
    [" with diff.noprefix on", ["diff.noprefix", "true"]],
    [" with no lines of context", ["diff.context", "0"]],
  ] as const)("the patch gives back every kind of file exactly%s", async (_with, setting) => {
    const latin1 = Buffer.from("caf\xe9\nna\xefve\n", "latin1");
    const { runtime, lane, checkout } = await finished((folder) => {
      writeFileSync(path.join(folder, "README.md"), latin1);
      writeFileSync(path.join(folder, "new.txt"), latin1);
      writeFileSync(path.join(folder, "crlf.txt"), "a\r\nb");
      writeFileSync(path.join(folder, "data.bin"), Buffer.from([0, 1, 255, 10, 13]));
      writeFileSync(path.join(folder, "empty.txt"), "");
      mkdirSync(path.join(folder, "folder"));
      if (process.platform !== "win32") symlinkSync("folder", path.join(folder, "link"));
    }, (workspace) => { git(workspace, "config", "core.autocrlf", "false"); if (setting.length > 0) git(workspace, "config", ...setting); });
    const objects = git(workspaces[0]!, "count-objects");
    await stderrOf(() => runtime.shutdown());
    expect(existsSync(checkout)).toBe(false);
    expect(git(workspaces[0]!, "count-objects")).toBe(objects);
    git(workspaces[0]!, "apply", lane.recoveryPatch!.path);
    const file = (name: string): Buffer => readFileSync(path.join(workspaces[0]!, name));
    expect([file("README.md"), file("new.txt")]).toEqual([latin1, latin1]);
    expect([file("crlf.txt").toString(), file("empty.txt").toString(), [...file("data.bin")]]).toEqual(["a\r\nb", "", [0, 1, 255, 10, 13]]);
    if (process.platform !== "win32") expect(readlinkSync(path.join(workspaces[0]!, "link"))).toBe("folder");
  });

  it("leaving the chat neither takes nor names the checkout of a lane that an earlier start ran", async () => {
    const { checkout, startAgain } = await finished(writeNew);
    const next = await startAgain();
    expect(await stderrOf(() => next.shutdown())).toBe("");
    expect(existsSync(checkout)).toBe(true);
  });

  it.each(["full-screen", "line"])("leaving the %s chat names the checkout of a lane still at work, and /resume-task goes on in it", async (chat) => {
    const { runtime, release, lane, startAgain } = await coderLaneSummarizing(ignoring);
    const { path: checkout } = lane.worktree!;
    writeFileSync(path.join(checkout, "run.log"), "log\n"); // git shows no change
    expect(runtime.canResumeInNextChat("bg-1")).toBe(true);
    const said = await stderrOf(async () => {
      runtime.detachForExit();
      await (chat === "line" ? runtime.reportKeptWork() : runtime.shutdown());
    });
    release();
    expect(said).toBe(`omega chat: work of a background lane (bg-1) is not merged and stays in ${checkout}. bg-1: its lane was still at work. To see or merge it: omega chat --session done-artifact-session, then /tasks.\n`);
    const next = await startAgain();
    expect(next.tasks[0]).toMatchObject({ status: "stale", worktree: { path: checkout } });
    expect(formatBackgroundTasks(next.tasks, false)).toContain("/resume-task bg-1");
    writeNew(checkout); // what the lane does next: a lane that ends without a change gives its checkout back
    await next.resumeBackgroundTask("bg-1", false);
    await Promise.allSettled(next.tasks.map((task) => task.promise));
    expect(next.tasks[0]).toMatchObject({ status: "done", worktree: { path: checkout } });
    expect(readFileSync(path.join(checkout, "run.log"), "utf8")).toBe("log\n");
  });

  it("a lane that ends without a change while the chat ends keeps the checkout the exit has named", async () => {
    const { runtime, release, lane } = await coderLaneSummarizing(ignoring);
    const { path: checkout } = lane.worktree!;
    const said = await stderrOf(async () => {
      runtime.detachForExit();
      await runtime.reportKeptWork();
    });
    expect(said).toContain(`stays in ${checkout}.`);
    release();
    await Promise.allSettled(runtime.tasks.map((task) => task.promise));
    expect(existsSync(checkout)).toBe(true);
  });

  it.skipIf(process.platform === "win32")("so does one whose removal had begun and was still asking git", async () => {
    const { runtime, release, lane } = await coderLaneSummarizing(ignoring);
    const { path: checkout } = lane.worktree!;
    const bin = folder();
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase " $* " in *" --show-toplevel "*) : > '${bin}/asked'; while [ ! -e '${bin}/go' ]; do sleep 0.02; done;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    release();
    await vi.waitFor(() => expect(existsSync(path.join(bin, "asked"))).toBe(true), { timeout: 10_000 });
    const said = await stderrOf(async () => {
      runtime.detachForExit();
      await runtime.reportKeptWork();
    });
    expect(said).toContain(`stays in ${checkout}.`);
    writeFileSync(path.join(bin, "go"), "");
    await Promise.allSettled(runtime.tasks.map((task) => task.promise));
    expect(existsSync(checkout)).toBe(true);
  }, 20_000);

  it("no lane is said to be resumable that /resume-task refuses", async () => {
    const { runtime, lane, release } = await coderLaneSummarizing(ignoring);
    const can = (): boolean => runtime.canResumeInNextChat("bg-1");
    const { target } = lane;
    expect(can()).toBe(true);
    expect(runtime.canResumeInNextChat("bg-2")).toBe(false);
    lane.target = "an agent that is gone";
    expect(can()).toBe(false);
    lane.target = target;
    lane.scriptLane = { runId: "osr-1" } as unknown as NonNullable<typeof lane.scriptLane>;
    expect(can()).toBe(false);
    delete lane.scriptLane;
    release();
    await Promise.allSettled(runtime.tasks.map((task) => task.promise));
    expect(can()).toBe(false); // finished
  });

  it("a checkout that lost files since its patch was taken goes, and the patch that has them is still the one named", async () => {
    const { checkout, runtime: next } = await finished((folder) => { writeNew(folder); writeFileSync(path.join(folder, "other.txt"), "other\n"); });
    await vi.waitFor(() => expect(next.tasks[0]!.recoveryPatch).toBeDefined(), { timeout: 10_000 });
    const whole = next.tasks[0]!.recoveryPatch!.path;
    for (const name of ["README.md", "other.txt"]) rmSync(path.join(checkout, name));
    expect(await stderrOf(() => next.shutdown())).toContain(`is saved in ${whole} (bg-1)`);
    expect(existsSync(checkout)).toBe(false);
  });

  it("a checkout that lost files and has new ones stays, and the patch that has the lost ones is still named", async () => {
    const { checkout, runtime: next } = await finished(writeNew);
    await vi.waitFor(() => expect(next.tasks[0]!.recoveryPatch).toBeDefined(), { timeout: 10_000 });
    const whole = next.tasks[0]!.recoveryPatch!.path;
    rmSync(path.join(checkout, "new.txt"));
    writeFileSync(path.join(checkout, "later.txt"), "later\n");
    expect(await stderrOf(() => next.shutdown())).toContain(`stays in ${checkout}`);
    expect(existsSync(checkout)).toBe(true);
    expect(next.tasks[0]!.recoveryPatch!.path).toBe(whole);
  });

  it.skipIf(process.platform === "win32")("when the process ends while a patch is made, git ends too and leaves no folder behind", async () => {
    const { lane, checkout } = await finished(writeNew);
    const scratch = (): string[] => readdirSync(temporary).filter((name) => name.startsWith("omega-lane-patch-"));
    await vi.waitFor(() => expect(lane.recoveryPatch).toBeDefined(), { timeout: 10_000 }); // the chat makes one itself when a lane ends
    const git = execSync("command -v git", { encoding: "utf8" }).trim();
    const started = path.join(temporary, "started");
    mkdirSync(path.join(temporary, "bin"));
    writeFileSync(path.join(temporary, "bin", "git"), `#!/bin/sh\ncase " $* " in *" add "*) echo $$ > '${started}'; sleep 60;; esac\nexec '${git}' "$@"\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${path.join(temporary, "bin")}:${process.env.PATH}`);
    const before = process.listeners("exit");
    const { exportBackgroundWorktreePatch } = await import("./background-worktrees.js");
    const patch = exportBackgroundWorktreePatch({ workspaceRoot: workspaces[0]!, taskId: "bg-1", worktree: lane.worktree! });
    await vi.waitFor(() => expect(readFileSync(started, "utf8")).toMatch(/^\d+\n$/u), { timeout: 10_000 });
    expect(scratch()).toHaveLength(1);
    for (const listener of process.listeners("exit")) if (!before.includes(listener)) (listener as () => void)();
    expect(scratch()).toEqual([]);
    expect(await patch).toBeUndefined();
    await vi.waitFor(() => expect(() => process.kill(-Number(readFileSync(started, "utf8")), 0)).toThrow(), { timeout: 5_000 });
    expect(existsSync(checkout)).toBe(true);
    expect(process.listeners("exit")).toEqual(before);
  });

  describe("the line at exit for several checkouts that stay", () => {
    /** Two checkouts that Omega made under `area`, and the line for them and for `more`. */
    const several = async (area = "area"): Promise<{ readonly made: readonly string[]; readonly line: (more?: readonly string[], why?: (id: string) => string | undefined) => string }> => {
      const { lane } = await finished(commitNew);
      mkdirSync(path.join(temporary, area));
      vi.stubEnv("TMPDIR", path.join(temporary, area));
      const { prepareBackgroundWorktree } = await import("./background-worktrees.js");
      const made: string[] = [];
      for (const taskId of ["bg-1", "bg-2"]) {
        const result = await prepareBackgroundWorktree({ workspaceRoot: workspaces[0]!, sessionId: "several", taskId });
        if (result.ok) made.push(result.worktree.path);
      }
      expect(made).toHaveLength(2);
      return {
        made,
        line: (more = [], why = () => undefined) => formatKeptWorkAtExit([...made, ...more].map((place, at) => {
          const id = `bg-${at + 1}`;
          return { ...lane, id, worktree: { ...lane.worktree!, path: place }, recoveryPatch: { path: `/p/${id}.patch`, createdAt: "", files: 1, bytes: 1 } };
        }), "s", [], ({ id }) => why(id)),
      };
    };
    const platform = process.platform;
    afterEach(() => { Object.defineProperty(process, "platform", { value: platform }); });

    it.skipIf(platform === "win32").each(["area", "it's two"])("says how many, and one command removes them, in %s", async (area) => {
      const { made, line } = await several(area);
      expect(line()).toContain(`work of 2 background lanes (bg-1, bg-2) is not merged and stays in ${path.dirname(made[0]!)}.`);
      execSync(/ To remove all 2: (.*)\n$/u.exec(line())![1]!, { cwd: tmpdir() });
      expect(made.filter((checkout) => existsSync(checkout))).toEqual([]);
    });

    it("has no command when one checkout can hold more than its patch", async () => {
      const { line } = await several();
      const said = line([], (id) => id === "bg-1" ? undefined : "it holds commits that are in no other branch");
      expect(said).toContain(". bg-2: it holds commits that are in no other branch. A patch made of its files: /p/bg-1.patch (bg-1). An older or incomplete patch, which may not hold everything that is there: /p/bg-2.patch (bg-2).");
      expect(said).not.toContain("To remove");
    });

    it("leaves out a folder elsewhere, and has no command when Omega did not make each one", async () => {
      const { made, line } = await several();
      const other = folder();
      expect(line([other])).toBe(line());
      const session = path.dirname(made[0]!);
      const byHand = path.join(session, "by-hand");
      mkdirSync(byHand);
      expect(line([byHand])).toContain(`work of 3 background lanes (bg-1, bg-2, bg-3) is not merged and stays in ${session}.`);
      expect(line([byHand])).not.toContain("To remove");
    });

    it.skipIf(platform === "win32")("has no command when a link leads to the checkouts", async () => {
      const { made, line } = await several();
      const session = path.dirname(made[0]!);
      renameSync(session, `${session}-moved`);
      symlinkSync(`${session}-moved`, session);
      expect(line()).toContain("work of 2 background lanes");
      expect(line()).not.toContain("To remove");
    });

    it.skipIf(platform === "win32").each([["RUNNER~1 a", true], ["R&D", false], ["100%", false], ["a,b", false]])("on Windows has a command in %j: %s", async (area, printed) => {
      const { made, line } = await several(area);
      Object.defineProperty(process, "platform", { value: "win32" });
      if (printed) expect(line()).toContain(` To remove all 2: cmd /c rmdir /s /q "${made[0]}" "${made[1]}"\n`);
      else expect(line()).not.toContain("To remove");
    });
  });

  it("a restored lane that names a folder Omega did not make: no line has a command to remove it", async () => {
    const { startAgain, lane } = await finished(commitNew);
    const other = folder();
    const next = await startAgain();
    next.tasks[0]!.worktree = { ...lane.worktree!, path: other };
    const { artifact: _none, ...cancelled } = { ...next.tasks[0]!, status: "cancelled" as const };
    const texts = [formatBackgroundTasks(next.tasks, false), formatBackgroundArtifact(cancelled, false)];
    for (const text of texts) {
      expect(text).toContain(other);
      expect(text).not.toContain("remove it:");
    }
  });

  it.skipIf(process.platform === "win32")("a checkout that cannot be moved stays whole, and the cancel names the patch", async () => {
    const { runtime, release, lane } = await coderLaneSummarizing();
    const checkout = lane.worktree!.path;
    writeNew(checkout);
    const files = readdirSync(checkout);
    chmodSync(path.dirname(checkout), 0o555);
    const said = await runtime.cancelBackgroundTask("bg-1", false);
    chmodSync(path.dirname(checkout), 0o755);
    release();
    await Promise.allSettled(runtime.tasks.map((task) => task.promise));
    expect(readdirSync(checkout)).toEqual(files);
    expect(git(checkout, "status", "--short")).toBe("?? new.txt");
    expect(said).toContain("worktree not released");
    expect(said).toContain(`saved    : ${lane.recoveryPatch!.path}`);
  });

  it.skipIf(process.platform === "win32")("a removal that did not end is finished at the next start, without a word", async () => {
    let printed = "";
    const { runtime, checkout, startAgain } = await finished((folder) => {
      writeNew(folder);
      mkdirSync(path.join(folder, "kept"));
      writeFileSync(path.join(folder, "kept", "a.txt"), "a\n");
      chmodSync(path.join(folder, "kept"), 0o555);
    }, undefined, (text) => { printed += text; });
    const leaving = `${checkout}.omega-leaving`;
    await stderrOf(() => runtime.shutdown());
    expect([existsSync(checkout), existsSync(leaving)]).toEqual([false, true]);
    expect(git(workspaces[0]!, "worktree", "list").split("\n")).toHaveLength(1);
    chmodSync(path.join(leaving, "kept"), 0o755);
    printed = "";
    await startAgain();
    expect(existsSync(leaving)).toBe(false);
    expect(printed).not.toContain("checkout");
  });

  it("the start-up sweep takes a new patch of an old checkout that changed since the last one", async () => {
    let printed = "";
    const { checkout, startAgain } = await finished(writeNew, undefined, (text) => { printed += text; });
    await startAgain();
    writeFileSync(path.join(checkout, "later.txt"), "later\n");
    makeOld(checkout);
    const next = await startAgain();
    expect(existsSync(checkout)).toBe(false);
    expect(printed).toContain(`their files that are not merged are saved in ${next.tasks[0]!.recoveryPatch!.path}. To take them: git apply <patch>`);
    expect(formatBackgroundArtifact(next.tasks[0]!, false)).toContain(`patch     : ${next.tasks[0]!.recoveryPatch!.path}`);
    expect(formatBackgroundTasks(next.tasks, false)).toContain(`patch   : ${next.tasks[0]!.recoveryPatch!.path}`);
    expect(readFileSync(next.tasks[0]!.recoveryPatch!.path, "utf8")).toContain("+later\n");
  });

  it("the start-up sweep removes an old checkout whose work is in another branch", async () => {
    const { checkout, startAgain } = await finished(commitNew);
    git(checkout, "branch", "taken");
    makeOld(checkout);
    await startAgain();
    expect(existsSync(checkout)).toBe(false);
  });

  it("a merge removes the checkout whose files it took, and keeps one with commits that no other branch has", async () => {
    const commitWithoutBranch = (folder: string): void => {
      writeNew(folder);
      git(folder, "checkout", "-q", "--detach");
      git(folder, "commit", "-q", "--allow-empty", "-m", "on no branch");
    };
    for (const [change, stays] of [[writeNew, false], [commitNew, false], [commitWithoutBranch, true]] as const) {
      const { runtime, lane, checkout } = await finished(change);
      writeFileSync(path.join(workspaces.at(-1)!, "new.txt"), "work\n");
      await runtime.recordMergeReceipt({ taskId: "bg-1", artifactId: lane.artifact!.id, turn: 1, deltas: [{ path: "new.txt", before: null, after: "work\n" }] });
      expect(lane.artifact?.mergeReceipts?.at(-1)?.status).toBe("applied");
      expect(existsSync(checkout)).toBe(stays);
      if (change === commitNew) expect(git(workspaces.at(-1)!, "show", `${lane.artifact!.worktree!.branch}:new.txt`)).toBe("work");
    }
  }, 30_000);
});

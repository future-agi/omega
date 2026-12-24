import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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
import { formatBackgroundArtifact } from "./background-tasks.js";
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

async function coderLaneSummarizing(prepare: (workspace: string) => void = () => {}) {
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
  const runtime = await createChatBackgroundRuntime({
    browserOriginPolicy: browserOriginPolicyFromConfig({}),
    app,
    provider,
    memory,
    tools: [],
    io: { stdout: { write: () => true } },
    isTty: false,
    json: false,
    sessionStore,
    sessionRecord,
    sessionId: "done-artifact-session",
    projectId: "done-artifact-project",
    workspaceRoot: workspace,
    getAgentSpec: () => agent,
    getHistory: () => [],
    approvedCommandPrefixes: () => [],
    sleep: async () => {},
    subagents: [{ id: "coder", name: "Coder", scope: "all", instructions: "Write docs." }],
  });

  let release!: () => void;
  summarizing.hold = new Promise<void>((resolve) => (release = resolve));
  const entered = new Promise<void>((resolve) => (summarizing.entered = resolve));
  const started = await runtime.startBackgroundTaskFromTool({ agentId: "coder", task: "add a Usage section" });
  expect(started).toMatchObject({ ok: true, id: "bg-1" });
  // The model has answered; the lane is now summarizing its checkout.
  await entered;
  return { runtime, release, lane: runtime.tasks[0]! };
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

  it("keeps the commits of a cancelled lane on its branch", async () => {
    const { runtime, release, lane } = await coderLaneSummarizing();
    const { path: checkout, branch } = lane.worktree!;
    commitNew(checkout);
    await runtime.cancelBackgroundTask("bg-1", true);
    release();
    await Promise.allSettled(runtime.tasks.map((task) => task.promise));
    expect(existsSync(checkout)).toBe(false);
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
  });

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
});

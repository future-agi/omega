import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { bestOfAttempts, formatBackgroundArtifact } from "./background-tasks.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";

// The export of a diff is the only git call that can fail here, as one past its deadline would.
const gitFailures = vi.hoisted(() => ({ diff: false }));
vi.mock("./git-exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./git-exec.js")>();
  return {
    ...actual,
    execGit: (args: readonly string[], options: Parameters<typeof actual.execGit>[1]) =>
      gitFailures.diff && args.includes("--binary")
        ? Promise.reject(new Error("git diff timed out"))
        : actual.execGit(args, options),
  };
});

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** Holds each run open until it is stopped or told how to end. */
class HoldingProvider implements ModelProvider {
  readonly id = "holding-coder";
  readonly supports = ["text"] as const;
  readonly finish = new Map<string, () => void>();
  readonly fail = new Map<string, () => void>();
  readonly stopped: string[] = [];

  generate(request: ModelRequest): Promise<ModelResponse> {
    const taskId = [
      ...JSON.stringify(request.messages).matchAll(
        /(?:Task id:|Continue background Coder lane) (bg-\d+)/gu,
      ),
    ].at(-1)![1]!;
    return new Promise((resolve, reject) => {
      const stop = (): void => {
        this.stopped.push(taskId);
        reject(new Error("aborted"));
      };
      if (request.signal?.aborted === true) stop();
      request.signal?.addEventListener("abort", stop, { once: true });
      this.finish.set(taskId, () => resolve({ content: "Finished." }));
      this.fail.set(taskId, () => reject(new Error("key refused")));
    });
  }
}

// A checkout that cannot be removed, as one that a child process still holds, and what is waited for before one is made.
const held = vi.hoisted(() => ({
  checkout: "",
  beforeCheckout: (_taskId: string): Promise<void> => Promise.resolve(),
}));
vi.mock("./background-worktrees.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./background-worktrees.js")>();
  return {
    ...actual,
    prepareBackgroundWorktree: async (
      input: Parameters<typeof actual.prepareBackgroundWorktree>[0],
    ) => {
      await held.beforeCheckout(input.taskId);
      return await actual.prepareBackgroundWorktree(input);
    },
    removeBackgroundWorktree: (input: Parameters<typeof actual.removeBackgroundWorktree>[0]) =>
      input.worktree.path === held.checkout
        ? Promise.resolve(false)
        : actual.removeBackgroundWorktree(input),
  };
});

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  gitFailures.diff = false;
  held.checkout = "";
  held.beforeCheckout = () => Promise.resolve();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function bestOfFixture() {
  const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-best-of-cancel-"));
  const home = mkdtempSync(path.join(tmpdir(), "omega-best-of-cancel-home-"));
  const env = { PATH: process.env.PATH, HOME: home, OMEGA_HOME: path.join(home, ".omega") };
  git(workspaceRoot, ["init", "--quiet"]);
  git(workspaceRoot, ["config", "user.email", "best-of-cancel@example.invalid"]);
  git(workspaceRoot, ["config", "user.name", "Best-of cancel test"]);
  git(workspaceRoot, ["commit", "--allow-empty", "--quiet", "-m", "first"]);
  recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "best-of", env });
  const provider = new HoldingProvider();
  const memory = new InMemoryMemoryStore();
  const agent: AgentSpec = {
    id: "omega-chat",
    name: "Omega Chat",
    instructions: "fixture",
    model: provider.id,
    tools: [],
  };
  const sessionStore = new InMemoryDurableRunStore();
  const sessionRecord = await sessionStore.create({
    agent,
    input: { input: "", sessionId: "best-of", workspaceId: "best-of" },
    metadata: { chatSessionId: "best-of", projectId: "best-of" },
  });
  const written: string[] = [];
  const runtime = await createChatBackgroundRuntime({
    browserOriginPolicy: browserOriginPolicyFromConfig({}),
    app: createOmega({ providers: [provider], memory }),
    provider,
    memory,
    tools: [],
    io: { env, stdout: { write: (text: string) => (written.push(text), true) } },
    isTty: false,
    json: false,
    sessionStore,
    sessionRecord,
    sessionId: "best-of",
    projectId: "best-of",
    workspaceRoot,
    verificationCommand: "true",
    getAgentSpec: () => agent,
    getHistory: () => [],
    approvedCommandPrefixes: () => [],
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10))),
    subagents: [{ id: "coder", name: "Coder", scope: "all", instructions: "Hold." }],
  });
  const task = (id: string) => runtime.tasks.find((entry) => entry.id === id)!;
  const calling = (id: string) =>
    vi.waitFor(() => expect(provider.finish.has(id)).toBe(true), { timeout: 10_000 });
  const checkouts: string[] = [];
  cleanups.push(async () => {
    await runtime.shutdown();
    for (const root of [...checkouts, workspaceRoot, home])
      rmSync(root, { recursive: true, force: true });
  });
  return {
    runtime,
    /** Waits for the model call of a run. */
    calling,
    /** Lets an attempt end with an error, once its model call is there. */
    fail: async (id: string): Promise<void> => {
      await calling(id);
      provider.fail.get(id)!();
      await vi.waitFor(() => expect(task(id).status).toBe("failed"), { timeout: 10_000 });
    },
    /** Lets an attempt end by itself, once its model call is there: the second waits for the answer of the first. */
    finish: async (id: string): Promise<void> => {
      await calling(id);
      provider.finish.get(id)!();
      await vi.waitFor(() => expect(task(id).status).toBe("done"), { timeout: 10_000 });
    },
    provider,
    written,
    task,
    /** What `/task <id>` prints. */
    shown: (id: string, json = false) =>
      formatBackgroundArtifact(task(id), json, bestOfAttempts(task(id), runtime.tasks)),
    /** Starts bg-1 with the attempts bg-2 and bg-3, each with a file that exists only in its checkout. */
    startWithFiles: async (): Promise<readonly [string, string]> => {
      await runtime.startBackgroundTask("coder --tries 2 make it", false);
      const made = ["bg-2", "bg-3"].map((id) => {
        const checkout = task(id).worktree!.path;
        checkouts.push(checkout);
        writeFileSync(path.join(checkout, "made.txt"), `work of ${id}\n`);
        return path.join(checkout, "made.txt");
      });
      return [made[0]!, made[1]!];
    },
  };
}

describe("cancelling a best-of-N background task", () => {
  it("saves the work of every attempt as a patch that /task names, then releases the checkouts", async () => {
    const { runtime, startWithFiles, task, shown } = await bestOfFixture();
    const made = await startWithFiles();

    const receipt = await runtime.cancelBackgroundTask("bg-1", false);

    expect(receipt).toContain("worktree released.");
    expect(made.map((file) => existsSync(file))).toEqual([false, false]);
    for (const [id, attempt] of [
      ["bg-2", 1],
      ["bg-3", 2],
    ] as const) {
      const patch = task(id).recoveryPatch!;
      expect(readFileSync(patch.path, "utf8")).toContain(`+work of ${id}`);
      const line = `attempt ${attempt} (${id}): recovery patch ${patch.path} (1 file)`;
      expect(receipt).toContain(line);
      expect(shown("bg-1")).toContain(line);
    }
    expect(JSON.parse(shown("bg-1", true))).toMatchObject({
      task: {
        reason: "cancelled",
        attempts: [
          { id: "bg-2", recoveryPatch: { files: 1 } },
          { id: "bg-3", recoveryPatch: { files: 1 } },
        ],
      },
    });
  });

  it("keeps the checkouts and names them when no patch can be written", async () => {
    const { runtime, startWithFiles, task, shown } = await bestOfFixture();
    const made = await startWithFiles();
    gitFailures.diff = true;

    const receipt = await runtime.cancelBackgroundTask("bg-1", false);

    expect(receipt).toContain("worktree kept");
    expect(receipt).not.toContain("worktree released");
    expect(made.map((file) => existsSync(file))).toEqual([true, true]);
    expect(receipt).toContain(`attempt 1 (bg-2): work kept in ${path.dirname(made[0])}`);
    expect(shown("bg-1")).toContain(`attempt 2 (bg-3): work kept in ${path.dirname(made[1])}`);
    expect(task("bg-3").worktree?.path).toBe(path.dirname(made[1]));
  });

  it("does not say that the worktree was released while one of them is still there", async () => {
    const { runtime, startWithFiles } = await bestOfFixture();
    held.checkout = path.dirname((await startWithFiles())[1]);

    const receipt = await runtime.cancelBackgroundTask("bg-1", false);

    expect(existsSync(held.checkout)).toBe(true);
    expect(receipt).not.toContain("worktree released");
    expect(receipt).toContain("attempt 2 (bg-3): recovery patch ");
    expect(receipt).toContain(`(1 file), its checkout is still there: ${held.checkout}`);
  });

  it("names the ignored files of the attempts, which no patch holds", async () => {
    const { runtime, startWithFiles } = await bestOfFixture();
    for (const made of await startWithFiles()) {
      writeFileSync(path.join(path.dirname(made), ".gitignore"), "*.log\n");
      writeFileSync(path.join(path.dirname(made), "run.log"), "log\n");
    }

    const receipt = await runtime.cancelBackgroundTask("bg-1", false);

    expect(receipt).toContain("not saved: run.log (ignored by git, removed with the worktree)");
  });

  it("says that a checkout is kept when an attempt committed its work there", async () => {
    const { runtime, startWithFiles } = await bestOfFixture();
    const checkout = path.dirname((await startWithFiles())[1]);
    git(checkout, ["add", "-A"]);
    git(checkout, ["commit", "-qm", "work"]);

    const receipt = await runtime.cancelBackgroundTask("bg-1", false);

    expect(existsSync(checkout)).toBe(true);
    expect(receipt).toContain(" worktree kept.");
  });

  it("points to an attempt that had already finished, which can still be merged", async () => {
    const { runtime, finish, startWithFiles, shown } = await bestOfFixture();
    const made = await startWithFiles();
    await finish("bg-2");

    const receipt = await runtime.cancelBackgroundTask("bg-1", false);

    for (const text of [receipt, shown("bg-1")]) {
      expect(text).toContain("attempt 1 (bg-2): finished, merge it with /merge-task bg-2");
      expect(text).toContain("attempt 2 (bg-3): recovery patch ");
    }
    expect(existsSync(made[0])).toBe(true);
    expect(runtime.prepareMergeTask("bg-2")).toMatchObject({ taskId: "bg-2" });
  });

  it("stops one that runs again itself after all attempts had failed, and saves its work", async () => {
    const { runtime, provider, calling, fail, startWithFiles, task, shown } = await bestOfFixture();
    await startWithFiles();
    await fail("bg-2");
    await fail("bg-3");
    await task("bg-1").promise;
    expect(task("bg-1").status).toBe("failed");

    await runtime.resumeBackgroundTask("bg-1", false);
    await calling("bg-1");
    const made = path.join(task("bg-1").worktree!.path, "made.txt");
    writeFileSync(made, "work of the second go\n");
    const receipt = await runtime.cancelBackgroundTask("bg-1", false);

    expect(provider.stopped).toEqual(["bg-1"]);
    expect(receipt).toContain("runtime aborted; the lane stopped spending. worktree released.");
    expect(task("bg-1").status).toBe("cancelled");
    expect(existsSync(made)).toBe(false);
    const patch = task("bg-1").recoveryPatch!;
    expect(readFileSync(patch.path, "utf8")).toContain("+work of the second go");
    expect(shown("bg-1")).toContain(`recovery patch: ${patch.path} (1 file)`);
  });

  it("stops one that was continued after it had finished, and keeps the finished work", async () => {
    const { runtime, provider, calling, finish, startWithFiles, task } = await bestOfFixture();
    const made = await startWithFiles();
    await finish("bg-2");
    await finish("bg-3");
    await task("bg-1").promise;

    await runtime.continueBackgroundTask({ id: "bg-1", message: "more", source: "operator" });
    await calling("bg-1");
    const receipt = await runtime.cancelBackgroundTask("bg-1", false);

    expect(provider.stopped).toEqual(["bg-1"]);
    expect(receipt).toContain("runtime aborted; the lane stopped spending.");
    expect(receipt).not.toContain("worktree released");
    expect(receipt).toContain("attempt 1 (bg-2): finished, merge it with /merge-task bg-2");
    expect(existsSync(made[0])).toBe(true);
  });

  it("starts no further attempt once it is cancelled", async () => {
    const { runtime, provider, written } = await bestOfFixture();
    const starting = runtime.startBackgroundTask("coder --tries 2 make it", false);
    expect(runtime.tasks.map((entry) => entry.id)).toEqual(["bg-1", "bg-2"]);

    await runtime.cancelBackgroundTask("bg-1", false);
    await starting;

    expect(runtime.tasks.map((entry) => [entry.id, entry.status])).toEqual([
      ["bg-1", "cancelled"],
      ["bg-2", "cancelled"],
    ]);
    expect(provider.finish.size).toBe(0);
    expect(written.join("")).not.toContain("started");
  });

  it("does not say that it has started when the cancel lands between two attempts", async () => {
    const { runtime, written } = await bestOfFixture();
    let makeCheckout = (): void => undefined;
    const secondAttempt = new Promise<void>((asked) => {
      held.beforeCheckout = (taskId) => {
        if (taskId !== "bg-3") return Promise.resolve();
        asked();
        return new Promise((resolve) => (makeCheckout = resolve));
      };
    });
    const starting = runtime.startBackgroundTask("coder --tries 2 make it", false);
    await secondAttempt;

    const cancelling = runtime.cancelBackgroundTask("bg-1", false);
    makeCheckout();
    await Promise.all([cancelling, starting]);

    expect(runtime.tasks.map((entry) => entry.status)).toEqual(Array(3).fill("cancelled"));
    expect(written.join("")).not.toContain("started");
  });
});

it("keeps the checkout of an attempt that was not chosen when its work cannot be saved", async () => {
  const { finish, startWithFiles, task } = await bestOfFixture();
  const made = await startWithFiles();
  gitFailures.diff = true;
  await finish("bg-2");
  await finish("bg-3");
  await task("bg-1").promise;

  expect(task("bg-1")).toMatchObject({ status: "done", bestOf: { winnerId: "bg-2" } });
  expect(existsSync(made[1])).toBe(true);
  expect(task("bg-3").worktree?.path).toBe(path.dirname(made[1]));
});

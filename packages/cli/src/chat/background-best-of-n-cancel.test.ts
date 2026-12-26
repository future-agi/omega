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

// A checkout that cannot be removed, as one that a child process still holds.
const held = vi.hoisted(() => ({ checkout: "" }));
vi.mock("./background-worktrees.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./background-worktrees.js")>();
  return {
    ...actual,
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
  it("names the saved work of every attempt, in the receipt and in /task", async () => {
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
      const line = `attempt ${attempt} (${id}): saved in ${patch.path} (to take it: git apply <patch>)`;
      expect(receipt).toContain(`\n    ${line}\n`);
      expect(shown("bg-1")).toContain(`\n  ${line}\n`);
    }
    // For programs nothing changes.
    expect(Object.keys((JSON.parse(shown("bg-1", true)) as { task: object }).task)).not.toContain(
      "attempts",
    );
  });

  it("names the folder of an attempt whose work could not be saved, and does not call it released", async () => {
    const { runtime, startWithFiles, shown } = await bestOfFixture();
    const made = await startWithFiles();
    gitFailures.diff = true;

    const receipt = await runtime.cancelBackgroundTask("bg-1", false);

    expect(receipt).not.toContain("worktree released");
    expect(made.map((file) => existsSync(file))).toEqual([true, true]);
    for (const text of [receipt, shown("bg-1")]) {
      expect(text).toContain(`attempt 1 (bg-2): its files are still in ${path.dirname(made[0])}`);
      expect(text).toContain(`attempt 2 (bg-3): its files are still in ${path.dirname(made[1])}`);
    }
  });

  it("does not say that the worktree was released while one of them is still there", async () => {
    const { runtime, startWithFiles } = await bestOfFixture();
    held.checkout = path.dirname((await startWithFiles())[1]);

    const receipt = await runtime.cancelBackgroundTask("bg-1", false);

    expect(existsSync(held.checkout)).toBe(true);
    expect(receipt).not.toContain("worktree released");
    expect(receipt).toMatch(/attempt 2 \(bg-3\): saved in .*; its files are still in /u);
  });

  it("points to an attempt that had already finished, which can still be merged", async () => {
    const { runtime, finish, startWithFiles, shown } = await bestOfFixture();
    const made = await startWithFiles();
    await finish("bg-2");

    const receipt = await runtime.cancelBackgroundTask("bg-1", false);

    for (const text of [receipt, shown("bg-1")]) {
      expect(text).toContain("attempt 1 (bg-2): finished; to merge it: /merge-task bg-2");
      expect(text).toContain("attempt 2 (bg-3): saved in ");
    }
    expect(existsSync(made[0])).toBe(true);
    expect(runtime.prepareMergeTask("bg-2")).toMatchObject({ taskId: "bg-2" });
  });

  it("has no line for an attempt that changed no file", async () => {
    const { runtime, calling, shown } = await bestOfFixture();
    await runtime.startBackgroundTask("coder --tries 2 make it", false);
    await calling("bg-2");

    const receipt = await runtime.cancelBackgroundTask("bg-1", false);

    expect(receipt).toContain("worktree released.");
    expect(`${receipt}${shown("bg-1")}`).not.toMatch(/attempt \d/u);
  });

  it("is cancelled by Esc while its attempts start, before anything was sent", async () => {
    const { runtime, provider, written } = await bestOfFixture();
    const esc = new AbortController();
    const starting = runtime.startBackgroundTask("coder --tries 3 make it", false, esc.signal);
    expect(runtime.tasks.map((entry) => entry.id)).toEqual(["bg-1", "bg-2"]);
    esc.abort();
    await starting;
    expect(written.join("")).toBe("  Cancelled, nothing was started.\n");
    // The checkout that was being made goes behind the answer, and nothing else comes.
    await vi.waitFor(() =>
      expect(runtime.tasks.map((entry) => entry.worktree)).toEqual([undefined, undefined]),
    );
    await new Promise((resolve) => {
      setTimeout(resolve, 300);
    });
    expect(runtime.tasks.map((entry) => entry.status)).toEqual(["cancelled", "cancelled"]);
    expect(provider.finish.size).toBe(0);
    expect(written).toHaveLength(1);
  });

  it("stops by Esc also the attempts that work already, and says how many had asked the model", async () => {
    const { runtime, provider, calling, written, shown } = await bestOfFixture();
    const esc = new AbortController();
    const starting = runtime.startBackgroundTask("coder --tries 3 make it", false, esc.signal);
    await calling("bg-2");
    const made = path.join(runtime.tasks[1]!.worktree!.path, "made.txt");
    writeFileSync(made, "work of bg-2\n");
    const asked = provider.finish.size;
    esc.abort();
    await starting;
    expect(written.join("")).toBe(
      asked === 1
        ? "  Cancelled. 1 attempt had already asked the model and was stopped. /cost has the answers that came in; a request that was cut off is not in it. /task bg-1 names the work that was saved, if there was any.\n"
        : `  Cancelled. ${asked} attempts had already asked the model and were stopped. /cost has the answers that came in; a request that was cut off is not in it. /task bg-1 names the work that was saved, if there was any.\n`,
    );
    await vi.waitFor(() => expect(existsSync(made)).toBe(false), { timeout: 10_000 });
    expect(shown("bg-1")).toMatch(/attempt 1 \(bg-2\): saved in /u);
    expect(provider.stopped).toContain("bg-2");
    expect(runtime.tasks.every((entry) => entry.status === "cancelled")).toBe(true);
    expect(provider.finish.size).toBe(asked);
  });

  it("leaves a task alone that had started when Esc comes", async () => {
    const { runtime, calling } = await bestOfFixture();
    const esc = new AbortController();
    await runtime.startBackgroundTask("coder make it", false, esc.signal);
    await calling("bg-1");
    esc.abort();
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
    expect(runtime.tasks[0]!.status).toBe("running");
  });

  it("is cancelled by Esc at its start as a single task too, and says a /cancel-task in its own words", async () => {
    const { runtime, provider, written } = await bestOfFixture();
    const esc = new AbortController();
    const starting = runtime.startBackgroundTask("coder make it", false, esc.signal);
    esc.abort();
    await starting;
    expect(written.splice(0).join("")).toBe("  Cancelled, nothing was started.\n");
    const second = runtime.startBackgroundTask(
      "coder make it",
      false,
      new AbortController().signal,
    );
    const { id } = runtime.tasks.at(-1)!;
    await runtime.cancelBackgroundTask(id, false);
    await second;
    expect(written.join("")).toBe(`  ${id} was cancelled during its start.\n`);
    expect(provider.finish.size).toBe(0);
  });

  it("starts no further attempt once it is cancelled", async () => {
    const { runtime, provider, written } = await bestOfFixture();
    const starting = runtime.startBackgroundTask("coder --tries 3 make it", false);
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
    const starting = runtime.startBackgroundTask("coder --tries 2 make it", false);
    await vi.waitFor(() => expect(runtime.tasks).toHaveLength(3), { timeout: 10_000 });

    await runtime.cancelBackgroundTask("bg-1", false);
    await starting;

    expect(runtime.tasks.map((entry) => entry.status)).toEqual(Array(3).fill("cancelled"));
    expect(written.join("")).not.toContain("started");
  });
});

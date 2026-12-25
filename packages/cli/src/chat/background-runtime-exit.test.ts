import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createOmega,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { describe, expect, it, onTestFinished } from "vitest";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";

type Answer = (request: ModelRequest) => Promise<ModelResponse>;
type BackgroundRuntime = Awaited<ReturnType<typeof createChatBackgroundRuntime>>;

const hang: Answer = (request) =>
  new Promise((_resolve, reject) => {
    request.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });

const until = async (done: () => boolean): Promise<void> => {
  while (!done()) await new Promise((resolve) => setTimeout(resolve, 5));
};

async function session(
  options: { readonly scope?: "all"; readonly afterRun?: Promise<void> } = {},
) {
  const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-runtime-exit-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", workspaceRoot, ...args], { encoding: "utf8", stdio: "pipe" });
  git("init", "--quiet");
  git("config", "user.email", "runtime-exit@example.invalid");
  git("config", "user.name", "Runtime exit test");
  git("commit", "--allow-empty", "--quiet", "-m", "fixture");
  const sessionStore = new InMemoryDurableRunStore();
  const agent: AgentSpec = {
    id: "omega-chat",
    name: "Omega Chat",
    instructions: "fixture",
    model: "exit-fixture",
    tools: [],
  };
  const created = await sessionStore.create({
    agent,
    input: { input: "", sessionId: "exit-session", workspaceId: "exit-project" },
    metadata: { chatSessionId: "exit-session", projectId: "exit-project" },
  });
  const settled: string[] = [];
  const open = async (answer: Answer, onAnswer?: () => void): Promise<BackgroundRuntime> => {
    const provider: ModelProvider = { id: "exit-fixture", supports: ["text"], generate: answer };
    const memory = new InMemoryMemoryStore();
    const app = createOmega({ providers: [provider], memory });
    if (options.afterRun !== undefined) {
      const run = app.runtime.run.bind(app.runtime);
      app.runtime.run = async (...args) => {
        const result = await run(...args);
        await options.afterRun;
        return result;
      };
    }
    return createChatBackgroundRuntime({
      browserOriginPolicy: browserOriginPolicyFromConfig({}),
      app,
      provider,
      memory,
      tools: [],
      io: {},
      isTty: false,
      json: true,
      sessionStore,
      sessionRecord: (await sessionStore.get(created.id))!,
      sessionId: "exit-session",
      projectId: "exit-project",
      workspaceRoot,
      getAgentSpec: () => agent,
      getHistory: () => [],
      approvedCommandPrefixes: () => [],
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10))),
      onTaskSettled: ({ task }) => {
        settled.push(task.id);
      },
      ...(onAnswer !== undefined ? { onLaneUsage: onAnswer } : {}),
      subagents: [
        {
          id: "coder",
          name: "Coder",
          scope: options.scope ?? "read-only",
          instructions: "fixture",
        },
      ],
    });
  };
  const stored = async () =>
    (
      (await sessionStore.get(created.id))?.metadata?.backgroundTasks as {
        status: string;
        result?: string;
      }[]
    )[0];
  const close = async (runtime: BackgroundRuntime): Promise<void> => {
    for (const task of runtime.tasks) {
      if (task.worktree !== undefined) git("worktree", "remove", "--force", task.worktree.path);
    }
    rmSync(workspaceRoot, { recursive: true, force: true });
  };
  const checkouts = () => git("worktree", "list", "--porcelain").match(/^worktree /gm);
  const branches = () => git("branch", "--format=%(refname:short)").split("\n");
  return { open, stored, settled, close, checkouts, branches };
}

describe("leaving the chat while a background task ends", () => {
  it.each(["line chat", "full screen"])(
    "saves an answer that was in before the exit (%s)",
    async (screen) => {
      const chat = await session();
      const runtime: BackgroundRuntime = await chat.open(
        async () => ({ content: "the paid answer", usage: { inputTokens: 1, outputTokens: 1 } }),
        () => runtime.detachForExit(),
      );
      onTestFinished(() => chat.close(runtime));
      await runtime.startBackgroundTaskFromTool({ agentId: "coder", task: "answer" });
      await until(() => runtime.tasks[0]?.answered === true || runtime.tasks[0]?.status === "done");
      await (screen === "line chat" ? runtime.settleAnsweredForExit() : runtime.shutdown());
      expect(await chat.stored()).toMatchObject({ status: "done", result: "the paid answer" });
      expect(chat.settled).toEqual([]); // a scheduled prompt must not start while the chat closes
    },
  );

  it("does not take a turn that calls a tool for the last answer", async () => {
    const chat = await session();
    const runtime: BackgroundRuntime = await chat.open(
      async () => ({
        content: "",
        toolCalls: [{ id: "1", name: "file_read", arguments: {} }],
        usage: { inputTokens: 1, outputTokens: 1 },
      }),
      () => runtime.detachForExit(),
    );
    onTestFinished(() => chat.close(runtime));
    await runtime.startBackgroundTaskFromTool({ agentId: "coder", task: "call a tool" });
    await runtime.tasks[0]!.promise;
    await runtime.settleAnsweredForExit();
    expect(await chat.stored()).toMatchObject({ status: "running" });
  });

  it("does not wait longer than its limit", async () => {
    let release!: () => void;
    const chat = await session({
      afterRun: new Promise((resolve) => {
        release = resolve;
      }),
    });
    const runtime = await chat.open(async () => ({ content: "late" }));
    onTestFinished(() => chat.close(runtime));
    await runtime.startBackgroundTaskFromTool({ agentId: "coder", task: "answer" });
    await until(() => runtime.tasks[0]?.answered === true);
    runtime.detachForExit();
    await runtime.settleAnsweredForExit(20);
    release();
    await runtime.tasks[0]!.promise;
    expect(await chat.stored()).toMatchObject({ status: "running" });
  });

  it("keeps a stopped task and its unsaved work for /resume-task after the full screen closes", async () => {
    const chat = await session({ scope: "all" });
    const first = await chat.open(hang);
    const started = await first.startBackgroundTaskFromTool({ agentId: "coder", task: "edit" });
    const file = path.join(started.worktree!.path, "unsaved.txt");
    writeFileSync(file, "work\n");
    first.detachForExit();
    const listeners = process.listenerCount("SIGINT");
    const closed = first.shutdown();
    expect(process.listenerCount("SIGINT")).toBe(listeners + 1); // a second Ctrl-C ends the exit, and names this task
    await closed;
    expect(process.listenerCount("SIGINT")).toBe(listeners);
    expect(await chat.stored()).toMatchObject({ status: "running" });
    expect(readFileSync(file, "utf8")).toBe("work\n");

    const next = await chat.open(async () => ({ content: "finished" }));
    onTestFinished(() => chat.close(next));
    expect(next.tasks).toMatchObject([{ id: "bg-1", status: "stale" }]);
    await next.resumeBackgroundTask("bg-1", false);
    expect(next.tasks[0]?.worktree?.path).toBe(started.worktree!.path);
    await next.tasks[0]!.promise;
    expect(next.tasks).toMatchObject([{ status: "done", result: "finished" }]);
    expect(existsSync(file)).toBe(true);
  });

  it.each(["before the exit", "while the chat closes"])(
    "removes the checkout of a task that ended with nothing unsaved %s",
    async (when) => {
      const chat = await session({ scope: "all" });
      const runtime: BackgroundRuntime = await chat.open(
        async () => ({ content: "finished", usage: { inputTokens: 1, outputTokens: 1 } }),
        () => {
          if (when === "while the chat closes") runtime.detachForExit();
        },
      );
      onTestFinished(() => chat.close(runtime));
      const started = await runtime.startBackgroundTaskFromTool({ agentId: "coder", task: "look" });
      const checkout = started.worktree!;
      if (when === "before the exit") {
        await runtime.tasks[0]!.promise;
        runtime.detachForExit();
      } else {
        await until(
          () => runtime.tasks[0]?.answered === true || runtime.tasks[0]?.status === "done",
        );
        await runtime.settleAnsweredForExit(20_000); // shutdown alone waits 1 s, too short for git on a busy machine
      }
      await runtime.shutdown();
      expect(await chat.stored()).toMatchObject({ status: "done", result: "finished" });
      expect(existsSync(checkout.path)).toBe(false);
      expect(chat.checkouts()).toHaveLength(1); // the workspace itself
      expect(chat.branches()).not.toContain(checkout.branch);
    },
  );
});

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

async function coderLaneSummarizing() {
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-done-artifact-ws-"));
  workspaces.push(workspace);
  execFileSync("git", ["init", "-q", workspace]);
  execFileSync("git", ["-C", workspace, "config", "user.email", "omega-test@example.invalid"]);
  execFileSync("git", ["-C", workspace, "config", "user.name", "Omega Test"]);
  writeFileSync(path.join(workspace, "README.md"), "fixture\n", "utf8");
  execFileSync("git", ["-C", workspace, "add", "README.md"]);
  execFileSync("git", ["-C", workspace, "commit", "-qm", "fixture"]);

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

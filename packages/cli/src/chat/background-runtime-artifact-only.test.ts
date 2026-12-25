import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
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
import { backgroundTaskAttention, formatBackgroundTasks } from "./background-tasks.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";
import { createLaneFixture, RESEARCHER } from "./lane-runtime-fixture.test-helper.js";
import { READY_MADE_SUBAGENTS } from "./subagents.js";

class FixtureProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  readonly id = "fixture-provider";

  async generate(_request: ModelRequest): Promise<ModelResponse> {
    return { content: "artifact text" };
  }
}

describe("chat background runtime artifact-only degradation (non-git workspace)", () => {
  it("records the environmental block, warns the operator exactly once, and stamps the artifact", async () => {
    const provider = new FixtureProvider();
    const memory = new InMemoryMemoryStore();
    const app = createOmega({ providers: [provider], memory });
    const sessionStore = new InMemoryDurableRunStore();
    const agent: AgentSpec = {
      id: "omega-chat",
      name: "Omega Chat",
      instructions: "fixture",
      model: provider.id,
      tools: [],
    };
    const sessionRecord = await sessionStore.create({
      agent,
      input: { input: "", sessionId: "artifact-only-session", workspaceId: "artifact-only-project" },
      metadata: { chatSessionId: "artifact-only-session", projectId: "artifact-only-project" },
    });
    // A plain directory that is NOT a git repo: coder lanes cannot get an isolated worktree here.
    const nonGitWorkspace = mkdtempSync(path.join(tmpdir(), "omega-non-git-ws-"));
    const written: string[] = [];
    const runtime = await createChatBackgroundRuntime({
      browserOriginPolicy: browserOriginPolicyFromConfig({}),
      app,
      provider,
      memory,
      tools: [],
      io: {
        stdout: {
          write: (chunk: string) => {
            written.push(chunk);
            return true;
          },
        },
      },
      isTty: false,
      json: false,
      sessionStore,
      sessionRecord,
      sessionId: "artifact-only-session",
      projectId: "artifact-only-project",
      workspaceRoot: nonGitWorkspace,
      getAgentSpec: () => agent,
      getHistory: () => [],
      approvedCommandPrefixes: () => [],
      sleep: async () => {},
      subagents: [{
        id: "coder",
        name: "Coder",
        scope: "all",
        instructions: "Implement changes.",
      }],
    });

    const first = await runtime.startBackgroundTaskFromTool({
      agentId: "coder",
      task: "create notes/alpha.md with three bullets",
    });
    expect(first).toMatchObject({
      ok: true,
      id: "bg-1",
      scope: "read-only",
      artifactOnly: true,
      worktreeUnavailableReason: "not_git_workspace",
    });

    const second = await runtime.startBackgroundTaskFromTool({
      agentId: "coder",
      task: "create notes/beta.md with three bullets",
    });
    expect(second).toMatchObject({
      ok: true,
      id: "bg-2",
      artifactOnly: true,
      worktreeUnavailableReason: "not_git_workspace",
    });

    // The up-front operator warning fires exactly once per session, not per lane.
    const notices = written.filter((chunk) => chunk.includes("can only propose changes"));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("git init");
    expect(notices[0]).toContain("/merge-task");

    await Promise.allSettled(runtime.tasks.map((task) => task.promise));

    const settled = runtime.tasks.find((task) => task.id === "bg-1");
    expect(settled).toMatchObject({
      status: "done",
      artifactOnly: true,
      worktreeUnavailableReason: "not_git_workspace",
    });
    // The degradation is stamped on the durable artifact so status/receipts stay honest on resume.
    expect(settled?.artifact).toMatchObject({
      artifactOnly: true,
      worktreeUnavailableReason: "not_git_workspace",
    });
    expect(settled?.artifact?.worktree).toBeUndefined();
  });
});

describe("chat background runtime clean-worktree retention", () => {
  it("releases a clean coder checkout as soon as the lane settles while retaining artifact evidence", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-clean-bg-ws-"));
    let worktreePath: string | undefined;
    try {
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
      const agent: AgentSpec = {
        id: "omega-chat",
        name: "Omega Chat",
        instructions: "fixture",
        model: provider.id,
        tools: [],
      };
      const sessionRecord = await sessionStore.create({
        agent,
        input: { input: "", sessionId: "clean-session", workspaceId: "clean-project" },
        metadata: { chatSessionId: "clean-session", projectId: "clean-project" },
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
        sessionId: "clean-session",
        projectId: "clean-project",
        workspaceRoot: workspace,
        getAgentSpec: () => agent,
        getHistory: () => [],
        approvedCommandPrefixes: () => [],
        sleep: async () => {},
        subagents: [{ id: "coder", name: "Coder", scope: "all", instructions: "Inspect only." }],
      });

      const started = await runtime.startBackgroundTaskFromTool({ agentId: "coder", task: "inspect without edits" });
      expect(started.ok).toBe(true);
      worktreePath = started.ok ? started.worktree?.path : undefined;
      expect(worktreePath).toBeDefined();
      await Promise.allSettled(runtime.tasks.map((task) => task.promise));

      const settled = runtime.tasks[0];
      expect(settled?.status).toBe("done");
      expect(settled?.worktree).toBeUndefined();
      expect(settled?.artifact?.worktree).toMatchObject({
        path: worktreePath,
        status: "",
        diffStat: "",
        diffSummary: "",
      });
      expect(existsSync(worktreePath!)).toBe(false);
    } finally {
      if (worktreePath !== undefined && existsSync(worktreePath)) {
        try {
          execFileSync("git", ["-C", workspace, "worktree", "remove", "--force", worktreePath]);
        } catch {
          rmSync(worktreePath, { recursive: true, force: true });
        }
      }
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});


describe("DX8-B-001 no-change merge retention", () => {
  it("retains untracked source bytes for another review, releasing only after an applied receipt", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-merge-retention-"));
    let checkout: string | undefined;
    let release!: (response: ModelResponse) => void;
    const response = new Promise<ModelResponse>((resolve) => { release = resolve; });
    try {
      execFileSync("git", ["init", "-q", workspace]);
      writeFileSync(path.join(workspace, "README.md"), "fixture\n");
      execFileSync("git", ["-C", workspace, "add", "README.md"]);
      execFileSync("git", ["-C", workspace, "-c", "user.name=Omega Test", "-c", "user.email=omega-test@example.invalid", "commit", "-qm", "fixture"]);
      const provider: ModelProvider = { id: "fixture-provider", supports: ["text"], generate: async () => response };
      const memory = new InMemoryMemoryStore();
      const app = createOmega({ providers: [provider], memory });
      const sessionStore = new InMemoryDurableRunStore();
      const agent: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "fixture", model: provider.id, tools: [] };
      const sessionRecord = await sessionStore.create({ agent, input: { input: "", sessionId: "merge-session", workspaceId: "merge-project" }, metadata: { chatSessionId: "merge-session", projectId: "merge-project" } });
      const runtime = await createChatBackgroundRuntime({
        browserOriginPolicy: browserOriginPolicyFromConfig({}),
        app, provider, memory, tools: [], io: { stdout: { write: () => true } }, isTty: false, json: false,
        sessionStore, sessionRecord, sessionId: "merge-session", projectId: "merge-project", workspaceRoot: workspace,
        getAgentSpec: () => agent, getHistory: () => [], approvedCommandPrefixes: () => [], sleep: async () => {},
        subagents: [{ id: "coder", name: "Coder", scope: "all", instructions: "Prepare a draft." }],
      });
      const started = await runtime.startBackgroundTaskFromTool({ agentId: "coder", task: "prepare draft" });
      checkout = started.ok ? started.worktree?.path : undefined;
      expect(checkout).toBeDefined();
      const bytes = "unmerged source bytes DX8-B-001\n";
      writeFileSync(path.join(checkout!, "draft.txt"), bytes);
      release({ content: "Draft prepared for review." });
      await Promise.allSettled(runtime.tasks.map((t) => t.promise));
      const task = runtime.tasks[0]!;
      expect(task.status).toBe("done");
      expect(task.worktree?.path).toBe(checkout);
      expect(task.artifact?.result).not.toContain(bytes.trim());
      const receipt = await runtime.recordMergeReceipt({ taskId: task.id, artifactId: task.artifact!.id, turn: 1, deltas: [] });
      expect(receipt?.mergeReceipts?.at(-1)?.status).toBe("no_changes");
      expect.soft(task.worktree?.path).toBe(checkout);
      expect(existsSync(path.join(checkout!, "draft.txt"))).toBe(true);
      expect(readFileSync(path.join(checkout!, "draft.txt"), "utf8")).toBe(bytes);
      const next = runtime.prepareMergeTask(task.id);
      expect(next).toMatchObject({ taskId: task.id, artifactId: task.artifact!.id });
      expect("prompt" in next && next.prompt).toContain(checkout!);
      // The existing applied-merge cleanup policy is unchanged by this narrow no_changes repair.
      writeFileSync(path.join(workspace, "draft.txt"), bytes);
      const applied = await runtime.recordMergeReceipt({ taskId: task.id, artifactId: task.artifact!.id, turn: 2, deltas: [{ path: "draft.txt", before: null, after: bytes }] });
      expect(applied?.mergeReceipts?.at(-1)?.status).toBe("applied");
      expect(task.worktree).toBeUndefined();
      expect(existsSync(checkout!)).toBe(false);
      expect(readFileSync(path.join(workspace, "draft.txt"), "utf8")).toBe(bytes);
    } finally {
      release({ content: "fixture cleanup" });
      if (checkout !== undefined && existsSync(checkout)) {
        try { execFileSync("git", ["-C", workspace, "worktree", "remove", "--force", checkout]); }
        catch { rmSync(checkout, { recursive: true, force: true }); }
      }
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});

describe("review of a finished lane that may write, whatever its role is called", () => {
  const writer = READY_MADE_SUBAGENTS.find((role) => role.id === "writer")!;
  const scribe = { ...writer, id: "scribe", name: "Scribe", source: "workspace" as const };

  it("keeps a writer and a project's own role ready to review until their merge receipt, and a read-only lane out", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-role-review-"));
    let release!: (response: ModelResponse) => void;
    const response = new Promise<ModelResponse>((resolve) => { release = resolve; });
    try {
      execFileSync("git", ["init", "-q", workspace]);
      writeFileSync(path.join(workspace, "README.md"), "fixture\n");
      execFileSync("git", ["-C", workspace, "add", "README.md"]);
      execFileSync("git", ["-C", workspace, "-c", "user.name=Omega Test", "-c", "user.email=omega-test@example.invalid", "commit", "-qm", "fixture"]);
      const { runtime } = await createLaneFixture({
        provider: { id: "fixture-provider", supports: ["text"], generate: async () => response },
        workspaceRoot: workspace,
        subagents: [RESEARCHER, writer, scribe],
      });
      for (const agentId of ["writer", "scribe"]) {
        const started = await runtime.startBackgroundTaskFromTool({ agentId, task: "draft the note" });
        writeFileSync(path.join(started.worktree!.path, "note.md"), "draft\n");
      }
      // A read-only lane gets a checkout too when it starts from a ref; it has nothing to merge.
      const reading = await runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: "read the note", baseRef: "HEAD" });
      expect(reading.worktree).toBeDefined();
      release({ content: "Done." });
      await Promise.allSettled(runtime.tasks.map((task) => task.promise));

      const states = () => runtime.tasks.map((task) => [task.target, task.status, backgroundTaskAttention(task).state]);
      expect(states()).toEqual([
        ["writer", "done", "ready-to-review"],
        ["scribe", "done", "ready-to-review"],
        ["researcher", "done", "landed"],
      ]);
      expect(formatBackgroundTasks(runtime.tasks, false).match(/attention: ready-to-review/g)).toHaveLength(2);

      const task = runtime.tasks[0]!;
      await runtime.recordMergeReceipt({
        taskId: task.id, artifactId: task.artifact!.id, turn: 1,
        deltas: [{ path: "note.md", before: null, after: "draft\n" }],
      });
      expect(states().map(([, , state]) => state)).toEqual(["landed", "ready-to-review", "landed"]);
    } finally {
      release({ content: "fixture cleanup" });
      const list = execFileSync("git", ["-C", workspace, "worktree", "list", "--porcelain"], { encoding: "utf8" });
      for (const [, checkout] of [...list.matchAll(/^worktree (.+)$/gm)].slice(1)) {
        execFileSync("git", ["-C", workspace, "worktree", "remove", "--force", checkout!]);
      }
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});

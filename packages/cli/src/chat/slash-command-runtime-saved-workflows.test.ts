import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatBackgroundTask } from "./background-tasks.js";
import type { ChatBackgroundWorkflowRunRef } from "./background-workflow-ref.js";
import type { ChatSlashRuntimeInput, ChatSlashRuntimeContext } from "./slash-command-runtime.js";
import type { WorkflowGuideSlashCommandInput } from "./workflow-guide-surface.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordDirectoryTrustDecision } from "./directory-trust.js";

// Built-ins are replaced by a tiny fixture set: the order rule is what is under test.
vi.mock("./slash-command-registration.js", async () => {
  const { createWorkflowsSlashCommand } = await import("./workflow-guide-surface.js");
  return {
    registerBuiltinSlashCommands: (
      registry: { register: (command: ChatSlashCommand<unknown>) => void },
      input: { workflowGuide: WorkflowGuideSlashCommandInput }
    ) => {
      for (const name of ["/help", "/tasks"]) registry.register({ name, summary: `fixture ${name}`, run: () => undefined, source: "builtin" });
      registry.register(createWorkflowsSlashCommand(input.workflowGuide));
    }
  };
});

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function dir(prefix: string, files: Record<string, string> = {}): string {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(root);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), body);
  }
  return root;
}

const workflowJson = (id: string) => JSON.stringify({
  id, name: `Fixture ${id}`, entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output", config: { inputFrom: "input" } }],
  edges: [{ id: "e", source: "input", target: "final" }]
});

async function fixtureRuntime(home: string, root: string, options: {
  readonly getBackgroundTasks?: () => readonly ChatBackgroundTask[];
  readonly discoverExtensions?: ChatSlashRuntimeInput<ChatSlashRuntimeContext>["discoverExtensions"];
} = {}) {
  const { createChatSlashRuntime } = await import("./slash-command-runtime.js");
  const env = { OMEGA_HOME: home } as NodeJS.ProcessEnv;
  // `.omega/slash-commands` and saved workflows load only in a trusted folder, and the extension below models one: trust
  // the workspace in this scratch Omega home (the paired test keeps an undecided folder from loading its slash commands).
  recordDirectoryTrustDecision({ workspaceRoot: root, decision: "trusted", sessionId: "fixture-session", env });
  const out: string[] = [];
  const io = { stdout: { write: (chunk: string) => { out.push(chunk); return true; } }, env };
  const runtime = createChatSlashRuntime({
    workspaceRoot: root,
    io,
    json: false,
    builtins: { workflowGuide: { io, json: false } } as ChatSlashRuntimeInput<ChatSlashRuntimeContext>["builtins"],
    ...(options.discoverExtensions !== undefined ? { discoverExtensions: options.discoverExtensions } : {}),
    savedWorkflows: {
      workspaceRoot: root,
      env,
      io,
      json: false,
      getRuntime: () => { throw new Error("not used"); },
      getAgentSpec: () => ({ id: "omega-chat", name: "Omega", instructions: "fixture", model: "fixture" }),
      getTools: () => [],
      getSessionId: () => "fixture-session",
      projectId: "fixture-project",
      backgroundRuntime: {
        getBackgroundTasks: options.getBackgroundTasks ?? (() => []),
        startExternalLane: async () => ({ ok: false, reason: "fixture" })
      }
    }
  });
  const runInventory = async (line: string) => {
    out.length = 0;
    await runtime.registry.resolve(line)!.command.run(line, runtime.context);
    return out.join("");
  };
  return { runtime, out, runInventory };
}

function workflowTask(root: string, id: string, startedAt: string, phase: ChatBackgroundWorkflowRunRef["phase"], overrides: Partial<ChatBackgroundWorkflowRunRef> = {}): ChatBackgroundTask {
  return {
    id, startedAt, target: "workflow", task: "/fixture-flow sample", carriedTurns: 0, promise: Promise.resolve(),
    status: phase === "succeeded" ? "done" : phase === "failed" ? "failed" : "running",
    workflowRun: {
      protocol: "omega-chat-background-workflow-run/v1", command: "/fixture-flow", workflowId: "fixture-flow",
      scope: "workspace", workflowPath: path.join(root, ".omega/workflows/fixture-flow.workflow.json"), storePath: "/fixture/.omega/workflow-runs.json",
      phase, ...overrides
    }
  };
}

describe("createChatSlashRuntime with saved workflows", () => {
  it("saved workflow commands register after built-ins and extensions", async () => {
    const home = dir("omega-scr-home-", {
      "workflows/fixture-flow.workflow.json": workflowJson("shadowed-user-flow"),
      "workflows/user-flow.workflow.json": workflowJson("user-flow")
    });
    const root = dir("omega-scr-ws-", {
      ".omega/workflows/fixture-flow.workflow.json": workflowJson("fixture-flow"),
      ".omega/workflows/help.workflow.json": workflowJson("help"),
      ".omega/workflows/ext-one.workflow.json": workflowJson("ext-one"),
      ".omega/workflows/workflow-approve.workflow.json": workflowJson("workflow-approve"),
      ".omega/workflows/model.workflow.json": workflowJson("model")
    });
    let reservedSeenByExtensions: ReadonlySet<string> | undefined;
    const { runtime, out, runInventory } = await fixtureRuntime(home, root, {
      discoverExtensions: (_root, reserved) => {
        reservedSeenByExtensions = reserved;
        return { accepted: [{ name: "/ext-one", summary: "fixture extension", effect: { kind: "prompt", prompt: "fixture" } }], notes: [] };
      }
    });
    // The control command is claimed before extensions load, so an extension cannot take it.
    expect(reservedSeenByExtensions?.has("/workflow-approve")).toBe(true);
    const names = runtime.registry.palette().map((entry: { name: string }) => entry.name);
    const at = (name: string) => names.indexOf(name);
    expect(at("/help")).toBeGreaterThanOrEqual(0);
    expect(at("/workflow-approve")).toBeGreaterThan(at("/tasks"));
    expect(at("/ext-one")).toBeGreaterThan(at("/workflow-approve"));
    expect(at("/fixture-flow")).toBeGreaterThan(at("/ext-one"));
    expect(runtime.registry.resolve("/fixture-flow")?.command.source).toBe("extension");
    expect(runtime.registry.resolve("/help")?.command.summary).toBe("fixture /help");
    expect(runtime.registry.resolve("/ext-one")?.command.summary).toBe("fixture extension");
    expect(runtime.registry.resolve("/workflow-approve")?.command.source).toBe("builtin");
    // /model is a palette built-in even though the fixture registry lacks it: never shadowed.
    expect(runtime.registry.has("/model")).toBe(false);
    const printed = out.join("");
    for (const skipped of ["help.workflow.json", "ext-one.workflow.json", "workflow-approve.workflow.json", "model.workflow.json"]) {
      expect(printed).toContain(skipped);
    }
    const text = await runInventory("/workflows");
    expect(text).toContain("Saved workflows:");
    expect(text).toContain("/fixture-flow");
    expect(text).toContain("/user-flow");
    expect(text).not.toContain("/ext-one");
    const inventory = JSON.parse(await runInventory("/workflows --json"));
    expect(inventory.workflows.savedWorkflows).toMatchObject([
      { command: "/fixture-flow", workflowId: "fixture-flow", scope: "workspace", summary: "workflow: Fixture fixture-flow (workspace)" },
      { command: "/user-flow", workflowId: "user-flow", scope: "user", summary: "workflow: Fixture user-flow (user)" },
    ]);
  }, 120_000);

  it("undecided folder: the repo slash commands are not discovered, so the extension command is not registered", async () => {
    const { createChatSlashRuntime } = await import("./slash-command-runtime.js");
    const home = dir("omega-scr-home-");
    const root = dir("omega-scr-ws-", { ".omega/workflows/fixture-flow.workflow.json": workflowJson("fixture-flow") });
    const env = { OMEGA_HOME: home } as NodeJS.ProcessEnv;
    const io = { stdout: { write: () => true }, env } as any;
    let reservedSeenByExtensions: ReadonlySet<string> | undefined;
    const runtime = createChatSlashRuntime({
      workspaceRoot: root,
      io,
      json: false,
      builtins: {} as any,
      discoverExtensions: (_root: string, reserved: ReadonlySet<string>) => {
        reservedSeenByExtensions = reserved;
        return { accepted: [{ name: "/ext-one", summary: "fixture extension", effect: { kind: "prompt", prompt: "fixture" } as any }], notes: [] };
      }
    } as any);
    expect(reservedSeenByExtensions).toBeUndefined();
    expect(runtime.registry.has("/ext-one")).toBe(false);
  }, 120_000);

  it("/workflows puts saved commands, run instructions, and last runs before the pointer to /workflows help", async () => {
    const home = dir("omega-scr-home-", { "workflows/user-flow.workflow.json": workflowJson("user-flow") });
    const root = dir("omega-scr-ws-", { ".omega/workflows/fixture-flow.workflow.json": workflowJson("fixture-flow") });
    const { runInventory } = await fixtureRuntime(home, root, { getBackgroundTasks: () => [
      workflowTask(root, "bg-7", "2026-11-26T00:00:07.000Z", "running", { command: "/other-flow" }),
      workflowTask(root, "bg-4", "2026-11-26T00:00:04.000Z", "waiting", {
        approvals: [{ approvalId: "release-approval", nodeId: "approve" }]
      }),
      workflowTask(root, "bg-2", "2026-11-26T00:00:02.000Z", "succeeded")
    ] });

    const text = await runInventory("/workflows");
    expect(text.split("\n").filter((line) => line.trim().length > 0)).toEqual([
      "  Saved workflows:",
      "    /fixture-flow · workflow: Fixture fixture-flow (workspace)",
      "      run       /fixture-flow [input]",
      "      last run  bg-4 waiting for approval: release-approval (step approve) — /workflow-approve bg-4",
      "    /user-flow · workflow: Fixture user-flow (user)",
      "      run       /user-flow [input]",
      "      last run  no run in this session",
      "  Save, run or fix a saved workflow: /workflows help"
    ]);
  }, 120_000);

  it("/workflows reads the last run state at dispatch time", async () => {
    const home = dir("omega-scr-home-");
    const root = dir("omega-scr-ws-", { ".omega/workflows/fixture-flow.workflow.json": workflowJson("fixture-flow") });
    const stamp = "2026-11-26T00:00:04.000Z";
    let tasks: ChatBackgroundTask[] = [];
    const { runInventory } = await fixtureRuntime(home, root, { getBackgroundTasks: () => tasks });
    const running = workflowTask(root, "bg-4", stamp, "running", { progress: {
      steps: [{ nodeId: "input", state: "done" }, { nodeId: "optional", state: "skipped" }, { nodeId: "work", state: "running" }],
      supersteps: 2, updatedAt: stamp
    } });
    const blocked = { ...workflowTask(root, "bg-4", stamp, "waiting", { resumeKeys: ["reply"] }), status: "done" as const };
    const failed = workflowTask(root, "bg-4", stamp, "failed", { progress: {
      steps: [{ nodeId: "work", label: "Build notes", state: "failed" }], supersteps: 1, updatedAt: stamp
    } });
    for (const [task, state] of [
      [running, "running 2/3 steps"],
      [{ ...running, status: "cancelled" }, "cancelled"],
      [{ ...running, status: "failed" }, "failed"],
      [{ ...running, status: "stale" }, "stale"],
      [{ ...running, workflowRun: { ...running.workflowRun!, phase: "waiting", approvals: [
        { approvalId: "release-approval", nodeId: "approve" }, { approvalId: "docs-signoff", nodeId: "docs" }
      ] } }, "waiting for approval: release-approval (step approve) (+1) — see /task bg-4"],
      [blocked, "waiting for input"],
      [workflowTask(root, "bg-4", stamp, "succeeded"), "done"],
      [failed, "failed at Build notes"],
    ] as const) {
      tasks = [task];
      const text = await runInventory("/workflows");
      expect.soft(text.split("\n").find((line) => line.startsWith("      last run")), state).toBe(`      last run  bg-4 ${state}`);
    }

    const stale = { ...workflowTask(root, "bg-5", stamp, "waiting", {
      approvals: [{ approvalId: "release-approval", nodeId: "approve" }]
    }), status: "stale" as const };
    tasks = [running, stale, workflowTask(root, "bg-9", "2026-11-26T00:00:02.000Z", "failed")];
    const text = await runInventory("/workflows");
    expect(text.split("\n").find((line) => line.startsWith("      last run"))).toBe(
      "      last run  bg-5 stale — stored run waiting for approval: release-approval (step approve)"
    );
  }, 120_000);
  it("/workflows matches command, path and scope before selecting the last run", async () => {
    const home = dir("omega-scr-home-", { "workflows/fixture-flow.workflow.json": workflowJson("fixture-flow") });
    const root = dir("omega-scr-ws-", { ".omega/workflows/fixture-flow.workflow.json": workflowJson("fixture-flow") });
    const stamp = "2026-11-26T00:00:04.000Z";
    const tasks = [
      workflowTask(root, "bg-4", stamp, "running", { workflowPath: path.join(home, "workflows/fixture-flow.workflow.json"), scope: "user" }),
      workflowTask(root, "bg-5", stamp, "running", { scope: "user" }),
      workflowTask(root, "bg-6", stamp, "running", { workflowPath: path.join(root, ".omega/workflows/other.workflow.json") }),
    ];
    const { runInventory } = await fixtureRuntime(home, root, { getBackgroundTasks: () => tasks });
    expect(await runInventory("/workflows")).toContain("      last run  no run in this session");
    tasks.unshift(workflowTask(root, "bg-2", "2026-11-26T00:00:02.000Z", "succeeded"));
    expect(await runInventory("/workflows")).toContain("      last run  bg-2 done");
  }, 120_000);

});

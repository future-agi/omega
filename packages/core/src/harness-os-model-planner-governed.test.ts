// Model-driven planner through the governed command executor (pkg:146).
//
// harness-os-model-planner.test.ts checks the planner, classifier and prompt, with a stand-in inner
// executor. Here a scripted model plans a free-text task, createModelPlanExecutor hands the plan to the
// REAL createCommandPlanExecutor, and every step runs as a real command in a real local sandbox wrapped
// to record each exec. The host's approval policy (`riskyActions: "deny"` or `"require_approval"`) is
// the ctx.requestApproval callback a managed host supplies. No model or network is called.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createCommandPlanExecutor } from "./harness-os/managed/executor.js";
import type {
  ApprovalOutcome,
  CommandPlanStep,
  ManagedAgentSandboxPort,
  ManagedTaskExecutionContext,
  TaskStepResult
} from "./harness-os/managed/types.js";
import { MODEL_PLAN_FROM_TEXT_METADATA_KEY, createModelPlanExecutor, createModelPlanner, type PlannerModel } from "./harness-os-model-planner.js";
import { createLocalSandboxProvider } from "./harness-os/sandbox/local-provider.js";
import type { MemoryEvent } from "./harness-os-memory-event-log.js";
import type { SandboxWorkspace } from "./harness-os-sandbox.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function scriptedModel(...replies: string[]): PlannerModel & { calls: number } {
  const model = {
    id: "scripted",
    calls: 0,
    async generate() {
      model.calls += 1;
      return { text: replies.shift() ?? "" };
    }
  };
  return model;
}

const planReply = (steps: unknown[]) => JSON.stringify({ rationale: "scripted", steps });
/** A safe step: a real node process appending one letter to out.txt in the workspace. */
const append = (letter: string) => ({ command: process.execPath, args: ["-e", `require("fs").appendFileSync("out.txt", "${letter}")`] });
/** A step the classifier marks risky (file deletion) even though the model says it is not. */
const removeScratch = { command: "rm", args: ["-f", "scratch.txt"], risky: false };

type Policy = "deny" | "require_approval" | "approve";

/** A real local sandbox whose exec calls are recorded in order. */
function recordingSandbox() {
  const base = mkdtempSync(path.join(tmpdir(), "omega-model-plan-governed-"));
  dirs.push(base);
  const real = createLocalSandboxProvider({ baseDir: base });
  const execs: string[] = [];
  const sandbox = {
    ...real,
    kind: real.kind,
    createWorkspace: real.createWorkspace.bind(real),
    destroyWorkspace: real.destroyWorkspace.bind(real),
    collectArtifacts: real.collectArtifacts.bind(real),
    exec: async (workspace: SandboxWorkspace, input: Parameters<ManagedAgentSandboxPort["exec"]>[1]) => {
      execs.push([path.basename(input.command), ...(input.args ?? [])].join(" "));
      return real.exec(workspace, input);
    }
  } as unknown as ManagedAgentSandboxPort;
  return { sandbox, execs, real };
}

interface Drive {
  readonly ctx: ManagedTaskExecutionContext;
  readonly committed: TaskStepResult[];
  readonly approvals: Array<{ index: number; step: CommandPlanStep }>;
}

function governedContext(input: {
  workspace: SandboxWorkspace;
  sandbox: ManagedAgentSandboxPort;
  policy: Policy;
  cursor?: number;
  stepResults?: readonly TaskStepResult[];
}): Drive {
  const committed: TaskStepResult[] = [];
  const approvals: Array<{ index: number; step: CommandPlanStep }> = [];
  let memory = 0;
  const ctx = {
    task: {
      id: "task-governed",
      input: { kind: "command-plan", steps: [] },
      metadata: { [MODEL_PLAN_FROM_TEXT_METADATA_KEY]: "Write a, b and c into out.txt" },
      cursor: input.cursor ?? 0,
      stepResults: [...(input.stepResults ?? [])]
    },
    spec: { purpose: "file chores", allowedTools: [], sandboxPolicy: { kind: "local" } },
    workspace: input.workspace,
    sandbox: input.sandbox,
    artifacts: undefined,
    appendMemory: () => ({ id: `memory-${(memory += 1)}` }) as MemoryEvent,
    recallMemory: async () => ({ items: [], dropped: [] }),
    verify: async () => {
      throw new Error("no step here declares an artifact to verify");
    },
    // The host's approval policy for risky steps, as a managed host applies `approvalPolicy.riskyActions`.
    requestApproval: async (step: CommandPlanStep, index: number): Promise<ApprovalOutcome> => {
      approvals.push({ index, step });
      if (input.policy === "deny") return { status: "denied", reason: "riskyActions: deny" };
      if (input.policy === "approve") return { status: "approved" };
      return { status: "suspend", request: { id: `approval-${index}`, stepIndex: index } as never };
    },
    commitStep: async (result: TaskStepResult) => {
      committed.push(result);
    }
  } as unknown as ManagedTaskExecutionContext;
  return { ctx, committed, approvals };
}

function outFile(workspace: SandboxWorkspace): string {
  try {
    return readFileSync(path.join(workspace.rootDir, "out.txt"), "utf8");
  } catch {
    return "";
  }
}

// Each step is a real node process; give the drives room on a loaded host.
const REAL_PROCESS_TIMEOUT_MS = 60_000;

describe.skipIf(process.platform === "win32")("model plan through the governed command executor", { timeout: REAL_PROCESS_TIMEOUT_MS }, () => {
  it("runs a safe model plan's steps in plan order, each a real command in the sandbox", async () => {
    const { sandbox, execs, real } = recordingSandbox();
    const workspace = await real.createWorkspace({ label: "ordered" });
    const model = scriptedModel(planReply([append("a"), append("b"), append("c")]));
    const executor = createModelPlanExecutor({ planner: createModelPlanner({ model }), inner: createCommandPlanExecutor() });
    const drive = governedContext({ workspace, sandbox, policy: "deny" });

    const outcome = await executor.executeTask(drive.ctx);

    expect(outcome.kind).toBe("completed");
    expect(execs.map((exec) => /"(\w)"\)$/.exec(exec)?.[1])).toEqual(["a", "b", "c"]);
    expect(outFile(workspace)).toBe("abc");
    expect(drive.committed.map((step) => [step.index, step.status])).toEqual([[0, "passed"], [1, "passed"], [2, "passed"]]);
    expect(drive.approvals).toEqual([]);
    expect(model.calls).toBe(1);
  });

  it("denies an unsafe model plan at its first risky step: that step and every later one never run", async () => {
    const { sandbox, execs, real } = recordingSandbox();
    const workspace = await real.createWorkspace({ label: "denied" });
    writeFileSync(path.join(workspace.rootDir, "scratch.txt"), "keep me");
    const model = scriptedModel(planReply([append("a"), removeScratch, append("c")]));
    const executor = createModelPlanExecutor({ planner: createModelPlanner({ model }), inner: createCommandPlanExecutor() });
    const drive = governedContext({ workspace, sandbox, policy: "deny" });

    const outcome = await executor.executeTask(drive.ctx);

    expect(outcome).toMatchObject({ kind: "denied", reason: "riskyActions: deny", result: { status: "denied" } });
    // The model said `risky: false`; the classifier marked it risky, so the policy was asked.
    expect(drive.approvals.map(({ index, step }) => [index, step.command, step.risky])).toEqual([[1, "rm", true]]);
    expect(execs).toHaveLength(1);
    expect(outFile(workspace)).toBe("a");
    expect(readFileSync(path.join(workspace.rootDir, "scratch.txt"), "utf8")).toBe("keep me");
    expect(drive.committed.map((step) => step.index)).toEqual([0]);
  });

  it("runs nothing at all when the plan's first step is unsafe", async () => {
    const { sandbox, execs, real } = recordingSandbox();
    const workspace = await real.createWorkspace({ label: "first-unsafe" });
    const model = scriptedModel(planReply([{ command: "rm", args: ["-rf", "."] }, append("b")]));
    const executor = createModelPlanExecutor({ planner: createModelPlanner({ model }), inner: createCommandPlanExecutor() });
    const drive = governedContext({ workspace, sandbox, policy: "deny" });

    expect((await executor.executeTask(drive.ctx)).kind).toBe("denied");
    expect(execs).toEqual([]);
    expect(drive.committed).toEqual([]);
  });

  it("suspends at a risky step and, once approved, resumes the cached plan from that step without re-planning", async () => {
    const { sandbox, execs, real } = recordingSandbox();
    const workspace = await real.createWorkspace({ label: "resume" });
    writeFileSync(path.join(workspace.rootDir, "scratch.txt"), "remove me");
    // A second, different plan is scripted: a re-plan on resume would run it.
    const model = scriptedModel(planReply([append("a"), removeScratch, append("c")]), planReply([append("x")]));
    const executor = createModelPlanExecutor({ planner: createModelPlanner({ model }), inner: createCommandPlanExecutor() });

    const first = governedContext({ workspace, sandbox, policy: "require_approval" });
    expect((await executor.executeTask(first.ctx)).kind).toBe("awaiting_approval");
    expect(execs).toHaveLength(1);

    const resumed = governedContext({ workspace, sandbox, policy: "approve", cursor: 1, stepResults: first.committed });
    const outcome = await executor.executeTask(resumed.ctx);

    expect(outcome.kind).toBe("completed");
    expect(model.calls).toBe(1);
    expect(execs.slice(1).map((exec) => exec.split(" ")[0])).toEqual(["rm", path.basename(process.execPath)]);
    expect(outFile(workspace)).toBe("ac");
    expect(resumed.committed.map((step) => step.index)).toEqual([1, 2]);
  });
});

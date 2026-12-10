/**
 * The task model-call gate must admit the runtime's OWN completion contract.
 *
 * The executor bounds a task two ways from one number. `cfg.maxTurns` is the runtime's turn bound, and it
 * is also the limit on physical model calls (`createTaskModelAttemptGate`). Those two readings differ by
 * exactly the turns the runtime adds on purpose: after turns `0 .. maxTurns - 1` it forces ONE finalization
 * turn — the turn that writes the answer — and grants one retry if the model calls a tool during it.
 *
 * So a drive that actually reaches its cap needs `maxTurns + 1` calls, or `maxTurns + 2` in the retry case,
 * and a gate set to `maxTurns` refused precisely those. The run died `budget_exceeded` with no final message
 * after doing all of its work. Measured on an automation-fired run capped at 4 turns (WB-EE5-001).
 *
 * These tests hold the model at the behaviour that provokes it — one that never stops calling tools on its
 * own — and assert the answer arrives.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  OMEGA_AGENT_TASK_PROTOCOL,
  OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
  type ManagedTaskExecutionContext,
  type ManagedTaskRecord
} from "../types.js";
import { createManagedAgentSpec } from "../spec.js";
import { createAgentLoopExecutor, MANAGED_FINALIZATION_ATTEMPT_HEADROOM } from "./executor.js";
import type { MemoryEvent, ModelProvider, ToolDefinition } from "../../../index.js";

const scratchDirs: string[] = [];
afterEach(async () => {
  await Promise.all(scratchDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const PROBE_TOOL: ToolDefinition = {
  name: "probe",
  description: "A read-only probe that always returns nothing.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { readOnly: true, risk: "low", approval: { mode: "never", reason: "hermetic probe" } },
  execute: () => []
};

/**
 * A model that calls `probe` on every turn it is allowed to. `answersWhenFinalizing` decides whether it
 * obeys the finalization turn or keeps calling tools through it — the two shapes the headroom covers.
 */
function relentlessProvider(calls: { toolChoices: (string | undefined)[] }, answersWhenFinalizing: boolean): ModelProvider {
  return {
    id: "managed-finalization-headroom-fixture",
    supports: ["text"],
    async generate(request) {
      calls.toolChoices.push(request.toolChoice);
      if (request.toolChoice === "none" && answersWhenFinalizing) {
        return { content: "Final answer from the evidence I have.", usage: { inputTokens: 4, outputTokens: 3 } };
      }
      return {
        content: "Still working.",
        toolCalls: [{ id: `call-probe-${calls.toolChoices.length}`, name: "probe", arguments: {} }],
        usage: { inputTokens: 4, outputTokens: 2 }
      };
    }
  };
}

async function agentGoalContext(): Promise<ManagedTaskExecutionContext> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "omega-finalization-headroom-"));
  scratchDirs.push(rootDir);
  const task: ManagedTaskRecord = {
    protocol: OMEGA_AGENT_TASK_PROTOCOL,
    id: "task-finalization-headroom",
    agentId: "managed-fixture-agent",
    title: "Managed fixture",
    status: "running",
    input: { kind: "agent-goal", goal: "Answer the question." },
    lineage: {
      protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
      treeId: "tree-finalization-headroom",
      rootTaskId: "task-finalization-headroom",
      nodeId: "root",
      kind: "root",
      depth: 0,
      dependencies: []
    },
    cursor: 0,
    approvedStepIndexes: [],
    stepResults: [],
    approvals: [],
    spend: { costUsd: 0, tokens: 0 },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  const spec = createManagedAgentSpec({
    id: task.agentId,
    name: "Managed Fixture Agent",
    purpose: "Complete a hermetic managed fixture.",
    accountId: "account-fixture",
    memoryScope: {
      protocol: "omega-memory-scope-ref/v0",
      id: "scope-finalization-headroom",
      scope: "process",
      agentId: task.agentId
    },
    sandboxPolicy: { kind: "local" },
    approvalPolicy: { riskyActions: "deny" }
  });
  let memorySequence = 0;
  return {
    task,
    spec,
    workspace: {
      id: "workspace-finalization-headroom",
      rootDir,
      providerId: "local-fixture",
      createdAt: "2026-09-02T00:00:00.000Z"
    },
    sandbox: {
      kind: "local",
      supportsHostWorkspaceFilesystem: true,
      createWorkspace: async () => {
        throw new Error("unexpected workspace creation");
      },
      destroyWorkspace: async () => {},
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 0 }),
      collectArtifacts: async () => []
    },
    artifacts: undefined,
    appendMemory: () => ({ id: `memory-${++memorySequence}` }) as MemoryEvent,
    recallMemory: async (input: { tokenBudget?: number } | undefined) => ({
      protocol: "omega-memory-pack/v0",
      packedAt: "2026-09-02T00:00:00.000Z",
      tokenBudget: input?.tokenBudget ?? 1024,
      tokensUsed: 0,
      items: [],
      dropped: []
    }),
    verify: async () => {
      throw new Error("unexpected verification");
    },
    requestApproval: async () => ({ status: "approved" }),
    commitStep: async () => {},
    recordModelAttempt: async () => "created",
    recordModelUsage: async () => "created"
  } as unknown as ManagedTaskExecutionContext;
}

const MAX_TURNS = 3;

describe("the task model-call gate admits the forced finalization turn", () => {
  it.each([Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER])("executes a task with the alpha-sized turn limit %s without overflowing headroom", async (maxTurns) => {
    let calls = 0;
    const provider: ModelProvider = {
      id: "large-turn-budget-fixture",
      supports: ["text"],
      async generate() {
        calls += 1;
        return { content: "Completed the bounded fixture.", usage: { inputTokens: 4, outputTokens: 3 } };
      }
    };
    const outcome = await createAgentLoopExecutor({ provider, buildTools: () => [], maxTurns }).executeTask(await agentGoalContext());
    expect(outcome.kind).toBe("completed");
    expect(calls).toBe(1);
    expect(outcome.kind === "completed" ? outcome.result.finalMessage?.text : undefined).toBe("Completed the bounded fixture.");
  });

  it("lets a run that spent every turn on tools still WRITE its answer", async () => {
    const calls = { toolChoices: [] as (string | undefined)[] };
    const executor = createAgentLoopExecutor({
      provider: relentlessProvider(calls, true),
      buildTools: () => [PROBE_TOOL],
      maxTurns: MAX_TURNS
    });

    const outcome = await executor.executeTask(await agentGoalContext());

    expect(outcome.kind).toBe("completed");
    expect(outcome.kind === "completed" ? outcome.result.finalMessage?.text : undefined)
      .toContain("Final answer");
    // maxTurns working turns, then exactly one finalization turn — the call the gate used to refuse.
    expect(calls.toolChoices).toHaveLength(MAX_TURNS + 1);
    expect(calls.toolChoices.filter((choice) => choice === "none")).toHaveLength(1);
  });

  it("also admits the ONE retry a model that calls tools during finalization is granted", async () => {
    const calls = { toolChoices: [] as (string | undefined)[] };
    const executor = createAgentLoopExecutor({
      provider: relentlessProvider(calls, false),
      buildTools: () => [PROBE_TOOL],
      maxTurns: MAX_TURNS
    });

    const outcome = await executor.executeTask(await agentGoalContext());

    // A model that will not answer even when told to still fails — core's strictness is untouched. What
    // changed is WHY: the run now reaches the final-response contract instead of being cut off before it.
    expect(outcome.kind).toBe("failed");
    expect(calls.toolChoices.filter((choice) => choice === "none")).toHaveLength(2);
    expect(calls.toolChoices).toHaveLength(MAX_TURNS + MANAGED_FINALIZATION_ATTEMPT_HEADROOM);
    expect(outcome.kind === "failed" ? outcome.result.failureReason ?? "" : "")
      .not.toContain("model-call limit");
  });

  it("keeps the headroom bounded and declared, so the fuse is still a fuse", () => {
    expect(MANAGED_FINALIZATION_ATTEMPT_HEADROOM).toBe(2);
  });
});

/** Drive identity must survive approval/resume without changing runtime correlation or replaying tools. */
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
import { createAgentLoopExecutor } from "./executor.js";
import { createManagedObservationTrace, type ManagedRuntimeObservation } from "./observations.js";
import type { MemoryEvent, ModelProvider, ModelStreamEvent, ToolDefinition, TraceEvent } from "../../../index.js";

const scratchDirs: string[] = [];

afterEach(async () => {
  await Promise.all(scratchDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("managed observation identity across resumed drives", () => {
  it.each([false, true])("keeps resumed drive identity distinct with retry/failover=%s", async (failover) => {
    let providerCalls = 0;
    let toolExecutions = 0;
    const provider: ModelProvider = {
      id: "managed-reasoning-approval-fixture",
      supports: ["text"],
      async generate() {
        throw new Error("stream should be used");
      },
      async *stream(request): AsyncIterable<ModelStreamEvent> {
        providerCalls += 1;
        const reviewed = request.messages.some(
          (message) => message.role === "tool" && message.name === "reviewed_action"
        );
        yield { kind: "model.stream.started" };
        if (!reviewed) {
          yield { kind: "model.stream.reasoning", content: "This action needs human review." };
          yield { kind: "model.stream.delta", content: "Requesting review." };
          yield {
            kind: "model.stream.tool_call",
            toolCall: { id: "call-reviewed", name: "reviewed_action", arguments: {} }
          };
          yield {
            kind: "model.stream.completed",
            response: {
              content: "Requesting review.",
              toolCalls: [{ id: "call-reviewed", name: "reviewed_action", arguments: {} }],
              usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 }
            }
          };
          return;
        }
        yield { kind: "model.stream.reasoning", content: "The reviewed action completed." };
        yield { kind: "model.stream.delta", content: "Done." };
        yield {
          kind: "model.stream.completed",
          response: {
            content: "Done.",
            usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 }
          }
        };
      }
    };
    const reviewedAction: ToolDefinition = {
      name: "reviewed_action",
      description: "A fixture action that requires human review.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: {
        readOnly: false,
        risk: "high",
        approval: { mode: "always", reason: "fixture review" }
      },
      execute: async () => {
        toolExecutions += 1;
        return { ok: true };
      }
    };
    const failingPrimary: ModelProvider = {
      id: "managed-observation-unavailable",
      supports: ["text"],
      async generate() { throw Object.assign(new Error("503 fixture unavailable"), { replaySafe: true }); },
      async *stream(): AsyncIterable<ModelStreamEvent> {
        throw Object.assign(new Error("503 fixture unavailable"), { replaySafe: true });
      }
    };
    const observed: ManagedRuntimeObservation[] = [];
    const createExecutor = () => createAgentLoopExecutor({
      provider: failover ? failingPrimary : provider,
      ...(failover ? { fallbackProviders: [provider] } : {}),
      buildTools: () => [reviewedAction],
      observations: { sink: { record: (entry) => observed.push(entry) } }
    });
    const executor = createExecutor();
    const base = await agentGoalContext();
    const committed: unknown[] = [];
    let approved = false;
    const ctx = {
      ...base,
      spec: createManagedAgentSpec({
        id: base.task.agentId,
        name: "Managed Fixture Agent",
        purpose: "Complete a hermetic managed fixture.",
        accountId: "account-fixture",
        memoryScope: {
          protocol: "omega-memory-scope-ref/v0",
          id: "scope-managed-fixture",
          scope: "process",
          agentId: base.task.agentId
        },
        sandboxPolicy: { kind: "local" },
        approvalPolicy: { riskyActions: "require_approval" }
      }),
      requestApproval: async () => approved
        ? { status: "approved" as const }
        : {
            status: "suspend" as const,
            request: {
              id: "approval-reviewed",
              taskId: base.task.id,
              agentId: base.task.agentId,
              stepIndex: 0,
              command: ["reviewed_action"],
              reason: "fixture review",
              requestedAt: "2026-08-13T00:00:00.000Z",
              approvers: []
            }
          },
      commitStep: async (result: unknown) => {
        committed.push(result);
      }
    } as unknown as ManagedTaskExecutionContext;

    const waiting = await executor.executeTask(ctx);
    expect(waiting.kind).toBe("awaiting_approval");
    expect(providerCalls).toBe(1);
    expect(toolExecutions).toBe(0);

    const firstDriveCount = observed.length;
    approved = true;
    // Reconstructing the executor still resumes the same persisted checkpoint. A process-local
    // counter cannot be the drive identity; new producers must not reuse the prior drive's key.
    const completed = await (failover ? createExecutor() : executor).executeTask(ctx);
    expect(completed.kind).toBe("completed");
    expect(providerCalls).toBe(2);
    const first = observed.slice(0, firstDriveCount);
    const second = observed.slice(firstDriveCount);
    const driveIds = [first[0]!.driveId, second[0]!.driveId];
    expect(driveIds.every((id) => typeof id === "string" && id.length > 0)).toBe(true);
    expect(new Set(driveIds).size).toBe(2);
    expect(new Set(observed.map((entry) => `${entry.driveId}:${entry.seq}`)).size).toBe(observed.length);
    for (const [index, drive] of [first, second].entries()) {
      expect(new Set(drive.map((entry) => entry.driveId))).toEqual(new Set([driveIds[index]]));
      expect(drive.map((entry) => entry.seq)).toEqual(drive.map((_, seq) => seq));
      expect(drive.every((entry) => entry.taskId === ctx.task.id && entry.workspaceId === ctx.workspace.id)).toBe(true);
      expect(drive.every((entry) => entry.ownerAccountId === ctx.task.ownerAccountId)).toBe(true);
      const hostEvents = drive.filter((entry) => ["memory.recalled", "model.retry", "model.route.failover"].includes(entry.kind));
      expect(hostEvents.filter((entry) => entry.kind === "memory.recalled")).toHaveLength(1);
      expect(hostEvents.every((entry) => entry.runId === entry.driveId && entry.traceId === entry.driveId)).toBe(true);
      expect(drive.some((entry) => entry.runId.startsWith("run_") && entry.traceId.startsWith("trace_"))).toBe(true);
      expect(hostEvents.filter((entry) => entry.kind === "model.retry")).toHaveLength(failover ? 3 : 0);
      expect(hostEvents.filter((entry) => entry.kind === "model.route.failover")).toHaveLength(failover ? 1 : 0);
    }
    // Existing task/journal/checkpoint identity survives the new observation identity: the approved
    // pending call resumes once, then the original provider sees its tool result and completes.
    expect(toolExecutions).toBe(1);
    expect(committed).toHaveLength(1);
    expect(committed[0]).toMatchObject({
      assistantText: "Requesting review.",
      reasoning: "This action needs human review."
    });
  }, 30_000);
});

async function agentGoalContext(): Promise<ManagedTaskExecutionContext> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "omega-managed-drive-identity-"));
  scratchDirs.push(rootDir);
  const task = taskRecord({ kind: "agent-goal", goal: "Return the fixture answer." });
  const spec = createManagedAgentSpec({
    id: task.agentId,
    name: "Managed Fixture Agent",
    purpose: "Complete a hermetic managed fixture.",
    accountId: "account-fixture",
    memoryScope: {
      protocol: "omega-memory-scope-ref/v0",
      id: "scope-managed-fixture",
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
      id: "workspace-managed-fixture",
      rootDir,
      providerId: "local-fixture",
      createdAt: "2026-07-23T00:00:00.000Z"
    },
    sandbox: {
      kind: "local",
      supportsHostWorkspaceFilesystem: true,
      createWorkspace: async () => {
        throw new Error("unexpected workspace creation");
      },
      destroyWorkspace: async () => {},
      exec: async () => ({
        exitCode: 0,
        stdout: "",
        stderr: "",
        timedOut: false,
        durationMs: 0
      }),
      collectArtifacts: async () => []
    },
    artifacts: undefined,
    appendMemory: () => ({ id: `memory-${++memorySequence}` }) as MemoryEvent,
    recallMemory: async (input) => ({
      protocol: "omega-memory-pack/v0",
      packedAt: "2026-07-23T00:00:00.000Z",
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

function taskRecord(input: ManagedTaskRecord["input"]): ManagedTaskRecord {
  return {
    protocol: OMEGA_AGENT_TASK_PROTOCOL,
    id: `task-${input.kind}`,
    ownerAccountId: "account-fixture",
    agentId: "managed-fixture-agent",
    title: "Managed fixture",
    status: "running",
    input,
    lineage: {
      protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
      treeId: `tree-${input.kind}`,
      rootTaskId: `task-${input.kind}`,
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
}


describe("managed drive identity across runtime lanes and overflow", () => {
  it("retains runtime correlation and stamps host/deferred overflow under one immutable drive", async () => {
    const ctx = await agentGoalContext();
    const observed: ManagedRuntimeObservation[] = [];
    const runtimeEvent: TraceEvent = {
      id: "trace-event", traceId: "trace-runtime", runId: "run-runtime",
      kind: "model.requested", timestamp: "2026-09-20T00:00:00.000Z", data: {}
    };
    const drives = [0, 1].map(() => createManagedObservationTrace(ctx, {
      sink: { record: (entry) => observed.push(entry) }, dispatch: "deferred", maxEventsPerDrive: 2
    }));
    for (const drive of drives) {
      drive.emit("memory.recalled", {});
      drive.record(runtimeEvent);
      drive.emit("tool.started", {});
      drive.finish();
      drive.finish();
    }
    expect(observed).toHaveLength(6);
    expect(new Set(drives.map((drive) => drive.driveId)).size).toBe(2);
    expect(new Set(observed.map((entry) => `${entry.driveId}:${entry.seq}`)).size).toBe(6);
    for (const drive of drives) {
      const entries = observed.filter((entry) => entry.driveId === drive.driveId);
      expect(entries.map((entry) => entry.seq)).toEqual([0, 1, 2]);
      expect(entries[0]).toMatchObject({ runId: drive.driveId, traceId: drive.driveId });
      expect(entries[1]).toMatchObject({ runId: "run-runtime", traceId: "trace-runtime" });
      expect(entries[2]).toMatchObject({ runId: drive.driveId, traceId: drive.driveId, kind: "runtime.budget_warning", dropped: 1 });
    }
  });
});

// Omega's own model clients turn on the stream-cut resend grant (resendStreamCutBeforeOutput); the core default is off.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemoryEvent } from "../../../harness-os-memory-event-log.js";
import { createRetryingModelProvider } from "../../../model-retry.js";
import type { ModelProvider } from "../../../types.js";
import { createManagedAgentSpec } from "../spec.js";
import { OMEGA_AGENT_TASK_PROTOCOL, OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL, type ManagedTaskExecutionContext, type ManagedTaskRecord } from "../types.js";
import { createAgentLoopExecutor } from "./executor.js";

vi.mock("../../../model-retry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../model-retry.js")>();
  return { ...actual, createRetryingModelProvider: vi.fn(actual.createRetryingModelProvider) };
});

const scratch: string[] = [];
afterEach(async () => { await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

async function context(): Promise<ManagedTaskExecutionContext> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "omega-executor-grant-"));
  scratch.push(rootDir);
  const task = {
    protocol: OMEGA_AGENT_TASK_PROTOCOL, id: "task-grant", agentId: "grant-agent", ownerAccountId: "account-grant",
    title: "Grant", status: "running", input: { kind: "agent-goal", goal: "Answer briefly." },
    lineage: { protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL, treeId: "tree", rootTaskId: "task-grant", nodeId: "root", kind: "root", depth: 0, childOrdinal: 0, path: ["root"] },
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), stepResults: [], spend: { costUsd: 0, tokens: 0 }
  } as unknown as ManagedTaskRecord;
  const spec = createManagedAgentSpec({
    id: task.agentId, name: "Grant", purpose: "Hermetic fixture.", accountId: "account-grant",
    memoryScope: { protocol: "omega-memory-scope-ref/v0", id: "scope", scope: "process", agentId: task.agentId },
    sandboxPolicy: { kind: "local" }, approvalPolicy: { riskyActions: "deny" }
  });
  let memoryId = 0;
  return {
    task, spec, deployment: { processId: "process-grant", version: spec.version },
    workspace: { id: "workspace", rootDir, providerId: "local-fixture", createdAt: "2026-07-23T00:00:00.000Z" },
    sandbox: {
      kind: "local", supportsHostWorkspaceFilesystem: true,
      createWorkspace: async () => { throw new Error("unexpected workspace creation"); },
      destroyWorkspace: async () => {},
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 0 }),
      collectArtifacts: async () => []
    },
    artifacts: undefined,
    appendMemory: () => ({ id: `memory-${++memoryId}` }) as MemoryEvent,
    recallMemory: async (input: { tokenBudget?: number } | undefined) => ({ protocol: "omega-memory-pack/v0", packedAt: "2026-07-23T00:00:00.000Z", tokenBudget: input?.tokenBudget ?? 1024, tokensUsed: 0, items: [], dropped: [] }),
    verify: async () => { throw new Error("unexpected verification"); },
    requestApproval: async () => ({ status: "approved" }),
    commitStep: async () => {},
    recordModelAttempt: async () => "created",
    recordModelUsage: async () => "created",
    reserveModelSpend: async () => "created",
    settleModelSpend: async () => "created"
  } as unknown as ManagedTaskExecutionContext;
}

describe("managed executor stream-cut resend grant", () => {
  it("the managed agent loop asks for the stream-cut resend grant on its model provider", async () => {
    vi.mocked(createRetryingModelProvider).mockClear();
    const provider: ModelProvider = { id: "grant-adapter", supports: ["text"],
      async generate() { return { content: "The task is complete.", usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5 } }; } };
    await createAgentLoopExecutor({ provider, buildTools: () => [] }).executeTask(await context());
    expect(createRetryingModelProvider).toHaveBeenCalled();
    expect(vi.mocked(createRetryingModelProvider).mock.calls[0]![1]).toMatchObject({ resendStreamCutBeforeOutput: true });
  });
});

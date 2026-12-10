// A hand-built managed task context for managed-observations.ts. In production the managed runtime
// that owns the task supplies this object; here every durable port is a no-op, so the example needs
// no service, no database and no network.
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OMEGA_AGENT_TASK_PROTOCOL,
  OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
  createManagedAgentSpec,
  type ManagedAgentSpecInput,
  type ManagedTaskExecutionContext
} from "@omega/core/harness-os-managed-agents";

/**
 * A managed task context with no-op durable ports. `spec` adds to or replaces fields of the agent
 * spec (such as `allowedTools`, `budget` or `metadata`), and `ports` adds to or replaces fields of
 * the context itself (such as `modelAttemptCount` or the spend reservation ports). `createdAt` is
 * when the task was created; a `perTask.maxWallMs` deadline counts from it.
 */
export async function managedTaskContext(
  goal: string,
  spec: Partial<ManagedAgentSpecInput> = {},
  ports: Partial<Record<keyof ManagedTaskExecutionContext, unknown>> = {},
  createdAt = "2026-09-01T00:00:00.000Z"
): Promise<ManagedTaskExecutionContext> {
  const rootDir = await mkdtemp(join(tmpdir(), "omega-managed-"));
  const agentId = "support-agent";
  const agentSpec = createManagedAgentSpec({
    id: agentId,
    name: "Support agent",
    purpose: "Answer order questions.",
    accountId: "account-1",
    memoryScope: { protocol: "omega-memory-scope-ref/v0", id: "scope-1", scope: "process", agentId },
    sandboxPolicy: { kind: "local" },
    approvalPolicy: { riskyActions: "deny" },
    ...spec
  });
  return {
    task: {
      protocol: OMEGA_AGENT_TASK_PROTOCOL,
      id: "task-1",
      agentId,
      ownerAccountId: "account-1",
      title: "Answer an order question",
      status: "running",
      input: { kind: "agent-goal", goal },
      lineage: {
        protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
        treeId: "tree-1",
        rootTaskId: "task-1",
        nodeId: "root",
        kind: "root",
        depth: 0,
        childOrdinal: 0,
        path: ["root"]
      },
      createdAt,
      updatedAt: createdAt,
      stepResults: [],
      spend: { costUsd: 0, tokens: 0 }
    },
    spec: agentSpec,
    deployment: { processId: "process-1", version: 1 },
    workspace: { id: "workspace-1", rootDir, providerId: "local", createdAt },
    sandbox: {
      kind: "local",
      supportsHostWorkspaceFilesystem: true,
      createWorkspace: async () => { throw new Error("not used"); },
      destroyWorkspace: async () => {},
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 0 }),
      collectArtifacts: async () => []
    },
    artifacts: undefined,
    appendMemory: () => ({ id: "memory-1" }),
    recallMemory: async () => ({
      protocol: "omega-memory-pack/v0",
      packedAt: createdAt,
      tokenBudget: 1024,
      tokensUsed: 0,
      items: [],
      dropped: []
    }),
    verify: async () => { throw new Error("not used"); },
    requestApproval: async () => ({ status: "approved" }),
    commitStep: async () => {},
    recordModelAttempt: async () => "created",
    recordModelUsage: async () => "created",
    ...ports
  } as unknown as ManagedTaskExecutionContext;
}

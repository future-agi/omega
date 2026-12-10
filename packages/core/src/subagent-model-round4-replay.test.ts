import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { createProviderFailover } from "./harness-os/device/failover.js";
import { readTranscriptCheckpointState } from "./harness-os/managed/agent-loop/checkpoint.js";
import { AgentLoopAwaitingApproval } from "./harness-os/managed/agent-loop/errors.js";
import { createAgentLoopExecutor } from "./harness-os/managed/agent-loop/executor.js";
import type { ManagedNestedAgentRuntime } from "./harness-os/managed/agent-loop/nested-runtime.js";
import { createManagedAgentSpec } from "./harness-os/managed/spec.js";
import {
  OMEGA_AGENT_TASK_PROTOCOL,
  OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
  type ManagedTaskExecutionContext
} from "./harness-os/managed/types.js";
import type { ModelRetryOptions } from "./model-retry.js";
import { suspendableTool, ToolSuspension } from "./tool-suspension.js";
import type { ModelProvider, ModelResponse, ToolCall, ToolDefinition, TraceEvent } from "./types.js";

vi.mock("./model-retry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./model-retry.js")>();
  return {
    ...actual,
    createRetryingModelProvider: (provider: ModelProvider, options: ModelRetryOptions = {}) =>
      actual.createRetryingModelProvider(provider, { ...options, sleep: async () => {} })
  };
});

const scratch: string[] = [];
afterEach(async () => {
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const MEMBER = "member-one";
const USAGE = { inputTokens: 40, outputTokens: 10, totalTokens: 50 };
const PRIMARY = { providerId: "agent-vendor", modelId: "agent-model" };
const BACKUP = { providerId: "backup-vendor", modelId: "backup-model" };
const DELEGATE_CALL = { id: "call-delegate", name: "fixture_delegate", arguments: {} };
const REVIEWED_CALL = { id: "call-reviewed", name: "reviewed_action", arguments: {} };
const APPROVAL = {
  id: "approval-reviewed", taskId: "task-subagent", agentId: "subagent-agent", stepIndex: 0,
  command: [REVIEWED_CALL.name], reason: "fixture review", requestedAt: "2026-08-13T00:00:00.000Z", approvers: []
};
const EMPTY_SCHEMA = { type: "object", properties: {}, additionalProperties: false } as const;

function fakeProvider(
  id: string,
  route: typeof PRIMARY,
  { rootPlan = [[DELEGATE_CALL], [REVIEWED_CALL]], beforeMember }: {
    rootPlan?: readonly (readonly ToolCall[])[];
    beforeMember?: () => void | Promise<void>;
  } = {}
) {
  let rootCalls = 0;
  const memberAnswer = vi.fn(() => ({ content: `member finding from ${id}`, usage: USAGE }));
  const provider: ModelProvider = {
    id,
    supports: ["text"],
    route: { ...route, endpointId: "default" },
    async generate(request): Promise<ModelResponse> {
      if (request.agent.id.includes(MEMBER)) {
        await beforeMember?.();
        return memberAnswer();
      }
      const toolCalls = rootPlan[rootCalls++];
      return toolCalls === undefined
        ? { content: "The task is complete.", usage: USAGE }
        : { content: "", toolCalls: [...toolCalls], usage: USAGE };
    }
  };
  return { provider, route, memberAnswer, rootCalls: () => rootCalls };
}

function failMemberCall(): never {
  throw Object.assign(new Error("Fixture upstream outage"), { status: 503 });
}

function delegateTool(nestedRuntime: ManagedNestedAgentRuntime, beforeRun?: () => Promise<void>): ToolDefinition {
  return {
    name: DELEGATE_CALL.name,
    description: "Delegate to one member.",
    inputSchema: EMPTY_SCHEMA,
    annotations: { readOnly: true, risk: "low" },
    execute: async () => {
      await beforeRun?.();
      const output = await nestedRuntime.run({
        agentId: MEMBER, name: "Member one", instructions: "Look into it.", input: "Look into it.",
        toolNames: [], sessionId: `society:sub-1:${MEMBER}`
      });
      return { member: typeof output.content === "string" ? output.content : JSON.stringify(output.content) };
    }
  };
}

async function context(override?: typeof PRIMARY): Promise<ManagedTaskExecutionContext> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "omega-subagent-model-replay-"));
  scratch.push(rootDir);
  const spec = createManagedAgentSpec({
    id: APPROVAL.agentId, name: "Subagent model", purpose: "Hermetic fixture.", accountId: "account-subagent",
    memoryScope: { protocol: "omega-memory-scope-ref/v0", id: "scope", scope: "process", agentId: APPROVAL.agentId },
    sandboxPolicy: { kind: "local" }, approvalPolicy: { riskyActions: "require_approval" }
  });
  return {
    task: {
      protocol: OMEGA_AGENT_TASK_PROTOCOL, id: APPROVAL.taskId, agentId: spec.id, ownerAccountId: spec.accountId,
      title: "Subagent model", status: "running",
      input: {
        kind: "agent-goal", goal: "Delegate, then answer.", subagentModelPolicy: { mode: "inherit" },
        ...(override !== undefined ? { model: { execution: { ref: override } } } : {})
      },
      lineage: { protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL, treeId: "tree", rootTaskId: APPROVAL.taskId, nodeId: "root", kind: "root", depth: 0, dependencies: [] },
      createdAt: APPROVAL.requestedAt, updatedAt: APPROVAL.requestedAt,
      cursor: 0, approvedStepIndexes: [], approvals: [], stepResults: [], spend: { costUsd: 0, tokens: 0 }
    },
    spec,
    deployment: { processId: "process-subagent", version: spec.version },
    workspace: { id: "workspace", rootDir, providerId: "local-fixture", createdAt: APPROVAL.requestedAt },
    hostStateDir: path.join(rootDir, "host-state"),
    sandbox: {
      kind: "local", supportsHostWorkspaceFilesystem: true,
      createWorkspace: async () => { throw new Error("unexpected workspace creation"); },
      destroyWorkspace: async () => {},
      exec: async () => { throw new Error("unexpected sandbox execution"); },
      collectArtifacts: async () => []
    },
    artifacts: undefined,
    memoryEnabled: false,
    appendMemory: () => { throw new Error("unexpected memory append"); },
    recallMemory: async (input) => ({ protocol: "omega-memory-pack/v0", packedAt: APPROVAL.requestedAt, tokenBudget: input?.tokenBudget ?? 1024, tokensUsed: 0, items: [], dropped: [] }),
    verify: async () => { throw new Error("unexpected verification"); },
    requestApproval: async () => ({ status: "approved" }),
    commitStep: async () => {},
    recordModelAttempt: async () => "created",
    recordModelUsage: async () => "created",
    reserveModelSpend: async () => "created",
    settleModelSpend: async () => "created"
  };
}

function servedEvents(events: TraceEvent[]) {
  return events.filter((event) => event.kind === "model.subagent.served").map((event) => event.data);
}

async function expectApprovalReplay(route: typeof PRIMARY, { backup, undeclared = false }: {
  backup?: typeof BACKUP;
  undeclared?: boolean;
} = {}) {
  const primary = fakeProvider("agent-adapter", route, backup === undefined ? {} : { beforeMember: failMemberCall });
  const secondary = backup === undefined ? undefined : fakeProvider("backup-adapter", backup);
  const actual = secondary ?? primary;
  const { route: _route, ...undeclaredProvider } = primary.provider;
  const single = undeclared ? undeclaredProvider : primary.provider;
  const override = secondary === undefined ? single : createProviderFailover({
    providers: [primary.provider, secondary.provider], isHardFailure: () => true
  });
  const traced = undeclared ? { providerId: single.id, modelId: single.id } : actual.route;
  const ctx = await context(route);
  const reviewed = vi.fn(async () => ({ ok: true }));
  const events: TraceEvent[] = [];
  const newExecutor = () => createAgentLoopExecutor({
    provider: primary.provider,
    resolveModelProvider: () => override,
    trace: { record: (event) => { events.push(event); } },
    buildTools: (_provider, _spec, _context, nestedRuntime) => [delegateTool(nestedRuntime), {
      name: REVIEWED_CALL.name, description: "A fixture action requiring review.",
      inputSchema: EMPTY_SCHEMA, annotations: { readOnly: false, risk: "high" }, execute: reviewed
    }]
  });
  const waiting = await newExecutor().executeTask({
    ...ctx, requestApproval: async () => ({ status: "suspend", request: APPROVAL })
  });
  expect(waiting.kind).toBe("awaiting_approval");
  expect(primary.rootCalls()).toBe(2);
  expect(actual.memberAnswer).toHaveBeenCalledTimes(1);
  expect(servedEvents(events)).toEqual([expect.objectContaining(traced)]);

  const resumed = await newExecutor().executeTask(ctx);
  expect(resumed.kind).toBe("completed");
  expect(reviewed).toHaveBeenCalledTimes(1);
  expect(actual.memberAnswer).toHaveBeenCalledTimes(1);
  expect(servedEvents(events)).toEqual([expect.objectContaining(traced)]);
  expect(resumed.kind === "completed" && resumed.result.model).toEqual({ ...route, layer: "call" });
  expect(resumed.kind === "completed" && resumed.result.subagentModel).toEqual({ ...actual.route, policy: "inherit" });
}

it("(V-f) retains the answering leaf of a per-run override composite on approval replay", async () => {
  await expectApprovalReplay(PRIMARY, { backup: BACKUP });
});

it("(V-f) uses the override ref when a single route supplies no model identity", async () => {
  await expectApprovalReplay(PRIMARY, { undeclared: true });
});

it("(V-g) retains a supported multibyte model id on approval replay", async () => {
  await expectApprovalReplay({ ...PRIMARY, modelId: "界".repeat(100) });
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { resolve, promise };
}

it("(V-e) retains the answering leaf of a delegation drained after the pending checkpoint", async () => {
  const delegationEntered = deferred();
  const releaseDelegation = deferred();
  const primary = fakeProvider("agent-adapter", PRIMARY, {
    rootPlan: [[DELEGATE_CALL, REVIEWED_CALL]], beforeMember: failMemberCall
  });
  const secondary = fakeProvider("backup-adapter", BACKUP);
  const ctx = await context();
  const events: TraceEvent[] = [];
  const pendingAtSuspension: Array<ReturnType<typeof readTranscriptCheckpointState>> = [];
  const reviewed = vi.fn(async () => ({ ok: true }));
  const pausingTool = suspendableTool<ToolDefinition>({
    name: REVIEWED_CALL.name, description: "A read that pauses for input.",
    inputSchema: EMPTY_SCHEMA, annotations: { readOnly: true, risk: "low" },
    execute: async (_input, toolContext) => {
      if (toolContext.suspended !== undefined) return reviewed();
      await delegationEntered.promise;
      throw new ToolSuspension({ step: "paused" }, new AgentLoopAwaitingApproval(APPROVAL));
    }
  });
  const newExecutor = () => createAgentLoopExecutor({
    provider: primary.provider,
    fallbackProviders: [secondary.provider],
    toolConcurrency: 2,
    trace: {
      record: (event) => {
        events.push(event);
        if (event.kind === "tool.finished" && event.data?.callId === REVIEWED_CALL.id && event.data.ok === false) {
          pendingAtSuspension.push(readTranscriptCheckpointState(ctx.hostStateDir!));
          releaseDelegation.resolve();
        }
      }
    },
    buildTools: (_provider, _spec, _context, nestedRuntime) => [delegateTool(nestedRuntime, () => {
      delegationEntered.resolve();
      return releaseDelegation.promise;
    }), pausingTool]
  });
  const waiting = await newExecutor().executeTask(ctx);
  expect(waiting.kind).toBe("awaiting_approval");
  expect(pendingAtSuspension).toMatchObject([{ pendingToolTurn: { index: 0 } }]);
  expect(pendingAtSuspension[0]?.memberModelAttribution).toBeUndefined();
  expect(secondary.memberAnswer).toHaveBeenCalledTimes(1);
  expect(servedEvents(events)).toEqual([expect.objectContaining(BACKUP)]);

  const resumed = await newExecutor().executeTask(ctx);
  expect(resumed.kind).toBe("completed");
  expect(reviewed).toHaveBeenCalledTimes(1);
  expect(secondary.memberAnswer).toHaveBeenCalledTimes(1);
  expect(servedEvents(events)).toEqual([expect.objectContaining(BACKUP)]);
  expect(resumed.kind === "completed" && resumed.result.subagentModel).toEqual({ ...BACKUP, policy: "inherit" });
});

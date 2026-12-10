import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, vi } from "vitest";

import type { AgentLoopExecutorOptions } from "./harness-os/managed/agent-loop/executor.js";
import type { ManagedNestedAgentRunInput, ManagedNestedAgentRuntime } from "./harness-os/managed/agent-loop/nested-runtime.js";
import { createManagedAgentSpec } from "./harness-os/managed/spec.js";
import {
  OMEGA_AGENT_TASK_PROTOCOL,
  OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
  type ExecutorOutcome,
  type ManagedTaskExecutionContext,
} from "./harness-os/managed/types.js";
import type { ModelProvider, ModelRequest, ModelResponse, ToolDefinition } from "./types.js";

const workspaces: string[] = [];
afterEach(async () => {
  await Promise.all(workspaces.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

export const MEMBER = "member-one";
export const GOAL = "Audit the fixture module.";
export const USAGE = { inputTokens: 40, outputTokens: 10, totalTokens: 50 };
export const ROOT = { providerId: "vendor", modelId: "root-model", endpointId: "default" } as const;
export const PIN = { providerId: "vendor", modelId: "member-model", endpointId: "default" } as const;
export const OTHER = { providerId: "vendor", modelId: "other-model", endpointId: "default" } as const;
export const PIN_REF = `${PIN.providerId}/${PIN.modelId}`;
export const ROOT_REF = `${ROOT.providerId}/${ROOT.modelId}`;
export const ANSWER = { content: "Fixture answer.", usage: USAGE };
export const OTHER_TEXT = "Answer reported by the other model.";
export const OTHER_ANSWER = { ...ANSWER, content: OTHER_TEXT, raw: { model: OTHER.modelId } };
const PRICE = { inputPerMillionUsd: 1, outputPerMillionUsd: 4 };
const schema = { type: "object", properties: {}, additionalProperties: false } as const;

export function adapter(id: string, route: ModelProvider["route"], reply: (request: ModelRequest) => ModelResponse = () => ANSWER) {
  const generate = vi.fn(async (request: ModelRequest) => reply(request));
  const provider: ModelProvider = {
    id, supports: ["text"], honorsMaxOutputTokens: true, billing: "paid",
    hardBudget: { estimateInputTokens: () => 100 },
    ...(route === undefined ? {} : { route }),
    generate,
  };
  return { provider, generate };
}

export function delegatingRoot(route = ROOT as NonNullable<ModelProvider["route"]>, memberReply: ModelResponse = ANSWER) {
  return adapter("root-adapter", route, (request) => isMember(request) ? memberReply
    : hasToolResult(request) ? ANSWER : toolCall("fixture_delegate"));
}

export function hasToolResult(request: ModelRequest) {
  return request.messages.some(({ role }) => role === "tool");
}

export function isMember(request: ModelRequest) {
  return request.agent.id.includes(MEMBER);
}

export function toolCall(name: string): ModelResponse {
  return { content: "", usage: USAGE, toolCalls: [{ id: `call-${name}`, name, arguments: {} }] };
}

export const nestedInput: ManagedNestedAgentRunInput = {
  agentId: MEMBER, name: "Member one", instructions: GOAL, input: GOAL, toolNames: [], sessionId: "fixture-member",
};

export function fixtureTool(name: string, execute: ToolDefinition["execute"]): ToolDefinition {
  return { name, description: "Run a scripted audit step.", inputSchema: schema, annotations: { readOnly: true, approval: { mode: "never" } }, execute };
}

export function delegate(runtime: ManagedNestedAgentRuntime, input = nestedInput) {
  return fixtureTool("fixture_delegate", async () => ({ member: String((await runtime.run(input)).content) }));
}

export const buildDelegation: AgentLoopExecutorOptions["buildTools"] = (_provider, _spec, _ctx, runtime) => [delegate(runtime)];

export async function context(fields: Partial<Extract<ManagedTaskExecutionContext["task"]["input"], { kind: "agent-goal" }>> = {}, strict = false): Promise<ManagedTaskExecutionContext> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "omega-subagent-round5-"));
  workspaces.push(rootDir);
  const time = new Date().toISOString();
  const spec = createManagedAgentSpec({
    id: "fixture-agent", name: "Fixture agent", purpose: "Scripted model audit.", accountId: "fixture-account",
    memoryScope: { protocol: "omega-memory-scope-ref/v0", id: "scope", scope: "process", agentId: "fixture-agent" },
    sandboxPolicy: { kind: "local" }, approvalPolicy: { riskyActions: "deny" },
    ...(strict ? { metadata: { modelRoute: ROOT.modelId }, budget: { perTask: { maxTokens: 100_000, maxCostUsd: 1, maxWallMs: 60_000 } } } : {}),
  });
  return {
    task: {
      protocol: OMEGA_AGENT_TASK_PROTOCOL, id: "fixture-task", agentId: spec.id, ownerAccountId: spec.accountId,
      title: "Fixture audit", status: "running", input: { kind: "agent-goal", goal: GOAL, ...fields },
      lineage: { protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL, treeId: "tree", rootTaskId: "fixture-task", nodeId: "root", kind: "root", depth: 0, dependencies: [] },
      createdAt: time, updatedAt: time, cursor: 0, approvedStepIndexes: [], approvals: [], stepResults: [], spend: { costUsd: 0, tokens: 0 },
    },
    spec, deployment: { processId: "fixture-process", version: spec.version },
    workspace: { id: "fixture-workspace", rootDir, providerId: "local", createdAt: time },
    sandbox: {
      kind: "local", supportsHostWorkspaceFilesystem: true,
      createWorkspace: async () => { throw new Error("Unexpected workspace creation."); },
      destroyWorkspace: async () => {},
      exec: async () => { throw new Error("Unexpected sandbox execution."); },
      collectArtifacts: async () => [],
    },
    artifacts: undefined, memoryEnabled: false,
    appendMemory: () => { throw new Error("Unexpected memory append."); },
    recallMemory: async (input) => ({ protocol: "omega-memory-pack/v0", packedAt: time, tokenBudget: input?.tokenBudget ?? 1024, tokensUsed: 0, items: [], dropped: [] }),
    verify: async () => { throw new Error("Unexpected verification."); },
    requestApproval: async () => ({ status: "approved" }),
    commitStep: async () => {},
    recordModelAttempt: async () => "created",
    recordModelUsage: async () => "created",
    reserveModelSpend: async () => "created",
    settleModelSpend: async () => "created",
  };
}

export const PIN_MODES = ["fixed", "allowed-list explicit", "allowed-list implicit"] as const;
export function pinFields(mode: typeof PIN_MODES[number], ref = PIN_REF) {
  if (mode === "fixed") return { subagentModelPolicy: { mode: "fixed" }, subagentModelId: ref } as const;
  if (mode === "allowed-list explicit") return { subagentModelPolicy: { mode: "allowed-list", modelIds: [ref] }, subagentModelId: ref } as const;
  return { subagentModelPolicy: { mode: "allowed-list", modelIds: [ROOT_REF] } } as const;
}

export function result(outcome: ExecutorOutcome) {
  if (outcome.kind === "awaiting_approval") throw new Error("Unexpected approval request.");
  return outcome.result;
}

export function routing(provider: ModelProvider, model: string) {
  return { backend: "test", provider: "scripted", providerId: provider.id, model, priceTable: { [provider.id]: PRICE } };
}

export function rootToolResults(generate: ReturnType<typeof adapter>["generate"]) {
  return JSON.stringify(generate.mock.calls.flatMap(([request]) => isMember(request) ? [] : request.messages.filter(({ role }) => role === "tool")));
}

export function modelProbe(provider: ModelProvider, id: string): ModelRequest {
  return { agent: { id, name: id, instructions: GOAL, model: provider.id }, messages: [{ role: "user", content: GOAL }], tools: [], modalities: ["text"] };
}

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { createProviderFailover } from "./harness-os/device/failover.js";
import { createAgentLoopExecutor, type AgentLoopExecutorOptions } from "./harness-os/managed/agent-loop/executor.js";
import type { ManagedNestedAgentRuntime } from "./harness-os/managed/agent-loop/nested-runtime.js";
import { createManagedAgentSpec } from "./harness-os/managed/spec.js";
import {
  OMEGA_AGENT_TASK_PROTOCOL,
  OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
  type ExecutorOutcome,
  type ManagedTaskExecutionContext,
  type ManagedTaskRecord
} from "./harness-os/managed/types.js";
import { InMemoryModelResponseCache, withModelResponseCache } from "./model-response-cache.js";
import type { ModelProvider, ModelRequest, ModelResponse, ToolDefinition, TraceEvent } from "./types.js";

const scratch: string[] = [];
afterEach(async () => {
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const MEMBER = "member-one";
const USAGE = { inputTokens: 40, outputTokens: 10, totalTokens: 50 };
const ROOT = { providerId: "vendor", modelId: "agent-model", endpointId: "default" } as const;
const PIN = { providerId: "vendor", modelId: "member-model", endpointId: "default" } as const;
const BACKUP = { providerId: "backup-vendor", modelId: "backup-model", endpointId: "default" } as const;
const PIN_REF = `${PIN.providerId}/${PIN.modelId}`;
const PRICE = { inputPerMillionUsd: 1, outputPerMillionUsd: 4 };
const ANSWER = { content: "Fixture answer.", usage: USAGE };

function adapter(id: string, route: ModelProvider["route"], reply: (request: ModelRequest) => ModelResponse = () => ANSWER) {
  const generate = vi.fn(async (request: ModelRequest) => reply(request));
  const provider: ModelProvider = {
    id, supports: ["text"], honorsMaxOutputTokens: true, billing: "paid",
    hardBudget: { estimateInputTokens: () => 100 },
    ...(route !== undefined ? { route } : {}),
    generate
  };
  return { provider, generate };
}

function delegatingRoot() {
  return adapter("root-adapter", ROOT, (request) => request.messages.some(({ role }) => role === "tool") ? ANSWER : {
    content: "", usage: USAGE, toolCalls: [{ id: "delegate", name: "fixture_delegate", arguments: {} }]
  });
}

function delegateTool(nestedRuntime: ManagedNestedAgentRuntime): ToolDefinition {
  return {
    name: "fixture_delegate", description: "Delegate to one member.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: async () => ({ member: (await nestedRuntime.run({
      agentId: MEMBER, name: "Member one", instructions: "Find the answer.", input: "Find the answer.",
      toolNames: [], sessionId: `society:fixture:${MEMBER}`
    })).content })
  };
}

async function context(fields: Record<string, unknown> = {}, strict = false): Promise<ManagedTaskExecutionContext> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "omega-subagent-attest-"));
  scratch.push(rootDir);
  const time = new Date().toISOString();
  const task = {
    protocol: OMEGA_AGENT_TASK_PROTOCOL, id: "task-attest", agentId: "agent-attest", ownerAccountId: "account-attest",
    title: "Route attestation", status: "running", input: { kind: "agent-goal", goal: "Find the answer.", ...fields },
    lineage: { protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL, treeId: "tree", rootTaskId: "task-attest", nodeId: "root", kind: "root", depth: 0, childOrdinal: 0, path: ["root"] },
    createdAt: time, updatedAt: time, stepResults: [], spend: { costUsd: 0, tokens: 0 }
  } as unknown as ManagedTaskRecord;
  const spec = createManagedAgentSpec({
    id: task.agentId, name: "Route attestation", purpose: "Hermetic fixture.", accountId: "account-attest",
    memoryScope: { protocol: "omega-memory-scope-ref/v0", id: "scope", scope: "process", agentId: task.agentId },
    sandboxPolicy: { kind: "local" }, approvalPolicy: { riskyActions: "deny" },
    ...(strict ? { metadata: { modelRoute: ROOT.modelId }, budget: { perTask: { maxTokens: 100_000, maxCostUsd: 1, maxWallMs: 60_000 } } } : {})
  });
  return {
    task, spec, deployment: { processId: "process-attest", version: spec.version },
    workspace: { id: "workspace", rootDir, providerId: "local-fixture", createdAt: time },
    sandbox: {
      kind: "local", supportsHostWorkspaceFilesystem: true,
      createWorkspace: async () => { throw new Error("unexpected workspace creation"); },
      destroyWorkspace: async () => {},
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 0 }),
      collectArtifacts: async () => []
    },
    artifacts: undefined,
    appendMemory: () => ({ id: "fixture-memory" }),
    recallMemory: async (input: { tokenBudget?: number } | undefined) => ({ protocol: "omega-memory-pack/v0", packedAt: time, tokenBudget: input?.tokenBudget ?? 1024, tokensUsed: 0, items: [], dropped: [] }),
    verify: async () => { throw new Error("unexpected verification"); },
    requestApproval: async () => ({ status: "approved" }),
    commitStep: async () => {},
    recordModelAttempt: async () => "created",
    recordModelUsage: async () => "created",
    reserveModelSpend: async () => "created",
    settleModelSpend: async () => "created"
  } as unknown as ManagedTaskExecutionContext;
}

function result(outcome: ExecutorOutcome) {
  if (outcome.kind === "awaiting_approval") throw new Error("unexpected approval");
  return outcome.result;
}

function routing(providerId: string, model: string, additionalPrices: Record<string, typeof PRICE> = {}) {
  return { backend: "test", provider: "scripted", providerId, model, priceTable: { ...additionalPrices, [providerId]: PRICE } };
}

const buildDelegation: AgentLoopExecutorOptions["buildTools"] = (_provider, _spec, _ctx, nestedRuntime) => [delegateTool(nestedRuntime)];

it("(V-h) strict routing accepts a transparent layer over a cached adapter", async () => {
  const root = adapter("root-adapter", undefined);
  const cached = withModelResponseCache(root.provider, new InMemoryModelResponseCache());
  const provider: ModelProvider = Object.create(cached);
  const outcome = await createAgentLoopExecutor({
    provider, routing: routing(provider.id, ROOT.modelId), buildTools: () => []
  }).executeTask(await context({}, true));

  expect(outcome.kind, result(outcome).failureReason).toBe("completed");
  expect(root.generate).toHaveBeenCalledTimes(1);
  expect(result(outcome).modelRoutingReceipt?.model).toBe(ROOT.modelId);
});

it.each(["undeclared route", "matching route"] as const)("(V-h) strict routing accepts transparent layers over a cached fixed member adapter with %s", async (declaration) => {
  const root = delegatingRoot();
  const declared = declaration === "matching route";
  const pinned = adapter("member-adapter", declared ? PIN : undefined);
  const cache = new InMemoryModelResponseCache();
  const cacheGet = vi.spyOn(cache, "get");
  const cached = withModelResponseCache(pinned.provider, cache);
  const member: ModelProvider = Object.create(Object.create(cached), declared ? { route: { value: { ...PIN } } } : {});
  const events: TraceEvent[] = [];
  const outcome = await createAgentLoopExecutor({
    provider: root.provider, buildTools: buildDelegation, routing: routing(root.provider.id, ROOT.modelId),
    resolveModelProvider: () => ({ provider: member, routing: routing(member.id, PIN.modelId) }),
    trace: { record: (event) => { events.push(event); } }
  }).executeTask(await context({ subagentModelPolicy: { mode: "fixed" }, subagentModelId: PIN_REF }, true));

  expect(outcome.kind, result(outcome).failureReason).toBe("completed");
  expect(cacheGet).toHaveBeenCalledTimes(1);
  expect(pinned.generate).toHaveBeenCalledTimes(1);
  expect(result(outcome).subagentModelRoutingReceipt?.model).toBe(PIN.modelId);
  const served = { providerId: PIN.providerId, modelId: PIN.modelId };
  expect(result(outcome).subagentModel).toEqual({ ...served, policy: "fixed" });
  expect(events.filter(({ kind }) => kind === "model.subagent.served").map(({ data }) => data))
    .toEqual([{ nestedAgentId: expect.stringContaining(MEMBER), ...served }]);
});

it.each(["fixed", "allowed-list"] as const)("(V-b) %s rejects a call override above a linked cache", async (mode) => {
  const root = delegatingRoot();
  const pinned = adapter("member-adapter", PIN);
  const offList = adapter("backup-adapter", BACKUP);
  const cached = withModelResponseCache(pinned.provider, new InMemoryModelResponseCache());
  const decorated: ModelProvider = Object.create(cached, {
    generate: { value: offList.generate }, route: { value: BACKUP }
  });
  const outcome = await createAgentLoopExecutor({
    provider: root.provider, buildTools: buildDelegation, resolveModelProvider: () => decorated
  }).executeTask(await context({
    subagentModelPolicy: mode === "fixed" ? { mode } : { mode, modelIds: [PIN_REF] }, subagentModelId: PIN_REF
  }));

  expect(offList.generate, "An off-list adapter served a pinned member through the decorator").not.toHaveBeenCalled();
  expect(outcome.kind).toBe("denied");
  expect(result(outcome).failureCode).toBe("subagent_model_not_allowed");
  expect(pinned.generate).not.toHaveBeenCalled();
});

it.each([
  ["stream", { value: async function* () {} }],
  ["countTokens", { value: async () => ({ inputTokens: 10 }) }],
  ["route", { value: BACKUP }],
  ["requestModel", { value: BACKUP.modelId }]
] as const)("(V-b) fixed rejects an intermediate %s override above a linked cache", async (key, descriptor) => {
  const root = delegatingRoot();
  const pinned = adapter("member-adapter", PIN);
  const cached = withModelResponseCache(pinned.provider, new InMemoryModelResponseCache());
  // An outer matching declaration cannot hide a conflicting one between it and the link owner.
  const member: ModelProvider = Object.create(Object.create(cached, { [key]: descriptor }), { route: { value: PIN } });
  const outcome = await createAgentLoopExecutor({
    provider: root.provider, buildTools: buildDelegation, resolveModelProvider: () => member
  }).executeTask(await context({ subagentModelPolicy: { mode: "fixed" }, subagentModelId: PIN_REF }));

  expect(outcome.kind).toBe("denied");
  expect(result(outcome).failureCode).toBe("subagent_model_not_allowed");
  expect(root.generate).not.toHaveBeenCalled();
  expect(pinned.generate).not.toHaveBeenCalled();
});

it.each(["configured", "resolved"] as const)("(V-c) rejects a %s root failover before issuing a strict receipt", async (source) => {
  const primary = adapter("root-adapter", ROOT, () => { throw Object.assign(new Error("Fixture outage"), { status: 503 }); });
  const backup = adapter("backup-adapter", BACKUP);
  const composite = createProviderFailover({ providers: [primary.provider, backup.provider], isHardFailure: () => true });
  const route = routing(primary.provider.id, ROOT.modelId, { [backup.provider.id]: PRICE });
  const outcome = await createAgentLoopExecutor({
    provider: source === "configured" ? composite : primary.provider,
    routing: route, buildTools: () => [],
    resolveModelProvider: () => ({ provider: composite, routing: route })
  }).executeTask(await context(source === "resolved" ? { model: { execution: { ref: ROOT } } } : {}, true));

  expect(backup.generate, `The backup answered under receipt model ${result(outcome).modelRoutingReceipt?.model}`).not.toHaveBeenCalled();
  expect(primary.generate).not.toHaveBeenCalled();
  expect(outcome.kind).toBe("failed");
  expect(result(outcome).failureCode).toBe("budget_exceeded");
  expect(result(outcome).failureReason).toMatch(/composite/u);
  expect(result(outcome).modelRoutingReceipt).toBeUndefined();
});

it("(V-c) rejects a strict member failover before dispatch", async () => {
  const root = delegatingRoot();
  const pinned = adapter("member-adapter", PIN);
  const backup = adapter("backup-adapter", BACKUP);
  const composite = createProviderFailover({ providers: [pinned.provider, backup.provider] });
  const outcome = await createAgentLoopExecutor({
    provider: root.provider, buildTools: buildDelegation, routing: routing(root.provider.id, ROOT.modelId),
    resolveModelProvider: () => ({ provider: composite, routing: routing(pinned.provider.id, PIN.modelId) })
  }).executeTask(await context({ subagentModelPolicy: { mode: "fixed" }, subagentModelId: PIN_REF }, true));

  expect(root.generate).not.toHaveBeenCalled();
  expect(pinned.generate).not.toHaveBeenCalled();
  expect(backup.generate).not.toHaveBeenCalled();
  expect(outcome.kind).toBe("denied");
  expect(result(outcome).failureCode).toBe("subagent_model_not_allowed");
  expect(result(outcome).failureReason).toMatch(/composite/u);
  expect(result(outcome).subagentModelRoutingReceipt).toBeUndefined();
});

it.each(["member-model-revision", undefined])("(V-d) attributes a pinned response reported as %s separately from the receipt", async (responseModel) => {
  const root = delegatingRoot();
  const pinned = adapter("member-adapter", PIN, () => responseModel === undefined ? ANSWER : { ...ANSWER, raw: { model: responseModel } });
  const events: TraceEvent[] = [];
  const outcome = await createAgentLoopExecutor({
    provider: root.provider, buildTools: buildDelegation, routing: routing(root.provider.id, ROOT.modelId),
    resolveModelProvider: () => ({ provider: pinned.provider, routing: routing(pinned.provider.id, PIN.modelId) }),
    trace: { record: (event) => { events.push(event); } }
  }).executeTask(await context({ subagentModelPolicy: { mode: "fixed" }, subagentModelId: PIN_REF }, true));

  expect(outcome.kind).toBe("completed");
  expect(pinned.generate).toHaveBeenCalledTimes(1);
  expect(result(outcome).modelRoutingReceipt?.model).toBe(ROOT.modelId);
  expect(result(outcome).subagentModelRoutingReceipt?.model).toBe(PIN.modelId);
  const served = {
    providerId: PIN.providerId, modelId: responseModel ?? PIN.modelId,
    ...(responseModel === undefined ? {} : { servedModelMismatch: true })
  };
  expect(result(outcome).subagentModel).toEqual({ ...served, policy: "fixed" });
  expect(events.filter(({ kind }) => kind === "model.subagent.served").map(({ data }) => data))
    .toEqual([{ nestedAgentId: expect.stringContaining(MEMBER), ...served }]);
});

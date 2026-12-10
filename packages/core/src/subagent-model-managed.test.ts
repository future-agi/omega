/**
 * Per-subagent model choice on the managed (agent-loop) path: real managed loop, in-process fake
 * providers, no network. Members delegated through the executor's one bounded nested runtime run on the
 * task's chosen subagent model; a refused choice is denied before any model call.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createAgentTool } from "./agent-as-tool.js";
import { agent } from "./framework.js";
import { FileOmegaDurableTaskJournalStore } from "./durable-task-journal-store.js";
import type { MemoryEvent } from "./harness-os-memory-event-log.js";
import { createAgentLoopExecutor, type AgentLoopExecutorOptions } from "./harness-os/managed/agent-loop/executor.js";
import {
  createBoundedManagedNestedAgentRuntime,
  type ManagedNestedAgentRunInput,
  type ManagedNestedAgentRuntime
} from "./harness-os/managed/agent-loop/nested-runtime.js";
import type { ManagedRuntimeObservation } from "./harness-os/managed/agent-loop/observations.js";
import type { ManagedModelRoutingConfiguration } from "./harness-os/managed/model-routing.js";
import { createManagedAgentSpec } from "./harness-os/managed/spec.js";
import { chooseManagedSubagentModel } from "./harness-os/managed/agent-loop/subagent-model.js";
import {
  OMEGA_AGENT_TASK_PROTOCOL,
  OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
  type AgentGoalTaskInput,
  type ExecutorOutcome,
  type ManagedTaskExecutionContext,
  type ManagedTaskRecord
} from "./harness-os/managed/types.js";
import type { ModelPolicy } from "./model-registry/selection.js";
import type { ModelRetryOptions } from "./model-retry.js";
import type { ModelProvider, ModelRequest, ModelResponse, RunOutput, ToolDefinition } from "./types.js";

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

const PRICE = { inputPerMillionUsd: 1, outputPerMillionUsd: 4 };
const FAST = "vendor/subagent-fast";
const DEEP = "vendor/subagent-deep";
const MEMBER = "member-one";
const USAGE = { inputTokens: 40, outputTokens: 10, totalTokens: 50 };

interface Fake {
  readonly provider: ModelProvider;
  readonly requests: ModelRequest[];
  readonly memberRequests: () => number;
  readonly rootRequests: () => number;
}

/** A root turn delegates once, then answers; any member request is answered directly. */
function fakeProvider(id: string, extra: Partial<ModelProvider> = {}): Fake {
  const requests: ModelRequest[] = [];
  let rootCalls = 0;
  const isMember = (request: ModelRequest) => request.agent.id.includes(MEMBER);
  const provider: ModelProvider = {
    id,
    supports: ["text"],
    honorsMaxOutputTokens: true,
    billing: "paid",
    hardBudget: { estimateInputTokens: () => 100 },
    async generate(request): Promise<ModelResponse> {
      requests.push(request);
      if (isMember(request)) return { content: `member finding from ${id}`, usage: USAGE };
      rootCalls += 1;
      if (rootCalls === 1) {
        return { content: "", toolCalls: [{ id: "call-delegate", name: "fixture_delegate", arguments: {} }], usage: USAGE };
      }
      return { content: "The task is complete.", usage: USAGE };
    },
    ...extra
  };
  return {
    provider,
    requests,
    memberRequests: () => requests.filter(isMember).length,
    rootRequests: () => requests.filter((request) => !isMember(request)).length
  };
}

function delegateTool(nestedRuntime: ManagedNestedAgentRuntime): ToolDefinition {
  return {
    name: "fixture_delegate",
    description: "Delegate to one member.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: async () => {
      const output = await nestedRuntime.run({
        agentId: MEMBER, name: "Member one", instructions: "Look into it.", input: "Look into it.",
        toolNames: [], sessionId: `society:sub-1:${MEMBER}`
      });
      return { member: output.content };
    }
  };
}

type SubagentFields = Pick<AgentGoalTaskInput, "subagentModelPolicy" | "subagentModelId">;

async function context(
  fields: Record<string, unknown> = {},
  options: { readonly model?: ModelPolicy; readonly strict?: boolean; readonly hardLimits?: false } = {}
): Promise<ManagedTaskExecutionContext> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "omega-subagent-model-managed-"));
  scratch.push(rootDir);
  const task = {
    protocol: OMEGA_AGENT_TASK_PROTOCOL, id: "task-subagent", agentId: "subagent-agent", ownerAccountId: "account-subagent",
    title: "Subagent model", status: "running",
    input: { kind: "agent-goal", goal: "Delegate, then answer.", ...(options.model !== undefined ? { model: options.model } : {}), ...fields },
    lineage: { protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL, treeId: "tree", rootTaskId: "task-subagent", nodeId: "root", kind: "root", depth: 0, childOrdinal: 0, path: ["root"] },
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), stepResults: [], spend: { costUsd: 0, tokens: 0 }
  } as unknown as ManagedTaskRecord;
  const spec = createManagedAgentSpec({
    id: task.agentId, name: "Subagent model", purpose: "Hermetic fixture.", accountId: "account-subagent",
    memoryScope: { protocol: "omega-memory-scope-ref/v0", id: "scope", scope: "process", agentId: task.agentId },
    sandboxPolicy: { kind: "local" }, approvalPolicy: { riskyActions: "deny" },
    ...(options.strict === true ? {
      metadata: { modelRoute: "agent-model" },
      ...(options.hardLimits === false ? {} : { budget: { perTask: { maxTokens: 100_000, maxCostUsd: 1, maxWallMs: 60_000 } } })
    } : {})
  });
  let memoryId = 0;
  return {
    task, spec, deployment: { processId: "process-subagent", version: spec.version },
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

function result(outcome: ExecutorOutcome) {
  if (outcome.kind === "awaiting_approval") throw new Error("unexpected approval");
  return outcome.result;
}

function expectDenied(outcome: ExecutorOutcome, code: string): string {
  expect(outcome.kind).toBe("denied");
  expect(result(outcome)).toMatchObject({ status: "denied", failureCode: code, spend: { costUsd: 0, tokens: 0 } });
  if (outcome.kind === "denied") expect(outcome.reason).toBe(outcome.result.failureReason);
  expect(result(outcome).model).toBeUndefined();
  expect(result(outcome)).not.toHaveProperty("subagentModel");
  return result(outcome).failureReason!;
}

function route(providerId: string, model: string): ManagedModelRoutingConfiguration {
  return { backend: "test", provider: "scripted", model, providerId, priceTable: { [providerId]: PRICE } };
}

/** Resolve canonical `vendor/<model>` refs to the matching fake provider. */
function resolver(byModel: Record<string, Fake>, calls: string[] = []): AgentLoopExecutorOptions["resolveModelProvider"] {
  return (selection) => {
    calls.push(`${selection.ref.providerId}/${selection.ref.modelId}`);
    return Object.hasOwn(byModel, selection.ref.modelId) ? byModel[selection.ref.modelId]!.provider : undefined;
  };
}

function startedObservations(observed: readonly ManagedRuntimeObservation[]) {
  return observed.filter((observation) => observation.kind === "subagent.started");
}

describe("managed executor: per-subagent model choice", () => {
  it.each([{ mode: "fixed" }, { mode: "allowed-list", modelIds: [FAST] }] as const)(
    "$mode: refuses an agent tool that dispatches outside the managed member model route", async (subagentModelPolicy) => {
      const root = fakeProvider("agent-adapter");
      const fast = fakeProvider("fast-adapter");
      const tool = createAgentTool({
        name: "fixture_delegate", description: "Ask an SDK agent.",
        agent: agent({ id: MEMBER, name: "Member one", model: fast.provider.id, instructions: "Look into it.", memory: false }),
        options: { providers: [fast.provider], autoTracing: false },
        annotations: { readOnly: true },
        inputSchema: { type: "object", properties: {} }, mapInput: () => "Look into it.", selectOutput: (output) => String(output.content)
      });
      expect(tool.annotations?.metadata?.omegaUnpinnedMemberModel).toBe(true);

      const outcome = await createAgentLoopExecutor({
        provider: root.provider, buildTools: () => [tool], resolveModelProvider: resolver({ "subagent-fast": fast })
      }).executeTask(await context({ subagentModelPolicy, subagentModelId: FAST } satisfies SubagentFields));
      expect(outcome).toMatchObject({ kind: "denied", result: { status: "denied", failureCode: "subagent_model_not_allowed" } });
      expect(result(outcome).failureReason).toContain(`${tool.name} cannot prove its members use the task's ${subagentModelPolicy.mode} subagent model route`);
      expect(root.requests).toHaveLength(0);
      expect(fast.requests).toHaveLength(0);
    }
  );

  it("fixed: a member runs on its chosen model while the root stays on the task's model", async () => {
    const root = fakeProvider("agent-adapter");
    const fast = fakeProvider("fast-adapter");
    const deep = fakeProvider("deep-adapter");
    const observed: ManagedRuntimeObservation[] = [];
    const calls: string[] = [];
    const outcome = await createAgentLoopExecutor({
      provider: root.provider,
      buildTools: (_provider, _spec, _context, nestedRuntime) => [delegateTool(nestedRuntime)],
      resolveModelProvider: resolver({ "subagent-fast": fast, "subagent-deep": deep }, calls),
      observations: { sink: { record: (observation) => observed.push(observation) } }
    }).executeTask(await context({ subagentModelPolicy: { mode: "fixed" }, subagentModelId: FAST } satisfies SubagentFields));
    expect(outcome.kind).toBe("completed");
    expect(calls).toEqual([FAST]);
    expect(root.rootRequests()).toBe(2);
    expect(root.memberRequests()).toBe(0);
    expect(fast.memberRequests()).toBe(1);
    expect(fast.rootRequests()).toBe(0);
    expect(deep.requests).toHaveLength(0);
    expect(result(outcome).model).toEqual({ providerId: "agent-adapter", modelId: "agent-adapter", layer: "agent" });
    expect(result(outcome).subagentModel).toEqual({ providerId: "vendor", modelId: "subagent-fast", policy: "fixed" });
    const started = startedObservations(observed);
    expect(started).toHaveLength(1);
    expect(started[0]!.data).toMatchObject({ nestedModelProviderId: "vendor", nestedModelId: "subagent-fast" });
  });

  it("a subagentModelId without a policy is treated as fixed", async () => {
    const root = fakeProvider("agent-adapter");
    const deep = fakeProvider("deep-adapter");
    const outcome = await createAgentLoopExecutor({
      provider: root.provider,
      buildTools: (_provider, _spec, _context, nestedRuntime) => [delegateTool(nestedRuntime)],
      resolveModelProvider: resolver({ "subagent-deep": deep })
    }).executeTask(await context({ subagentModelId: DEEP }));
    expect(outcome.kind).toBe("completed");
    expect(deep.memberRequests()).toBe(1);
    expect(root.memberRequests()).toBe(0);
    expect(result(outcome).subagentModel).toEqual({ providerId: "vendor", modelId: "subagent-deep", policy: "fixed" });
  });

  it("allowed-list: a listed subagentModelId runs the member on that model", async () => {
    const root = fakeProvider("agent-adapter");
    const fast = fakeProvider("fast-adapter");
    const deep = fakeProvider("deep-adapter");
    const outcome = await createAgentLoopExecutor({
      provider: root.provider,
      buildTools: (_provider, _spec, _context, nestedRuntime) => [delegateTool(nestedRuntime)],
      resolveModelProvider: resolver({ "subagent-fast": fast, "subagent-deep": deep })
    }).executeTask(await context({ subagentModelPolicy: { mode: "allowed-list", modelIds: [FAST, DEEP] }, subagentModelId: DEEP }));
    expect(outcome.kind).toBe("completed");
    expect(deep.memberRequests()).toBe(1);
    expect(fast.requests).toHaveLength(0);
    expect(root.memberRequests()).toBe(0);
    expect(result(outcome).subagentModel).toEqual({ providerId: "vendor", modelId: "subagent-deep", policy: "allowed-list" });
  });

  it("allowed-list without an id: members run on the task's model when it is listed, and it is recorded", async () => {
    const root = fakeProvider("agent-adapter", { route: { providerId: "agent-vendor", endpointId: "default", modelId: "agent-model" } });
    const observed: ManagedRuntimeObservation[] = [];
    const outcome = await createAgentLoopExecutor({
      provider: root.provider,
      buildTools: (_provider, _spec, _context, nestedRuntime) => [delegateTool(nestedRuntime)],
      resolveModelProvider: () => { throw new Error("unexpected resolution"); },
      observations: { sink: { record: (observation) => observed.push(observation) } }
    }).executeTask(await context({ subagentModelPolicy: { mode: "allowed-list", modelIds: [FAST, "agent-vendor/agent-model"] } }));
    expect(outcome.kind).toBe("completed");
    expect(root.memberRequests()).toBe(1);
    expect(result(outcome).subagentModel).toEqual({ providerId: "agent-vendor", modelId: "agent-model", policy: "allowed-list" });
    expect(startedObservations(observed)[0]!.data).toMatchObject({ nestedModelProviderId: "agent-vendor", nestedModelId: "agent-model" });
  });

  it("inherit: members run on the task's call-layer model and it is recorded", async () => {
    const root = fakeProvider("agent-adapter");
    const call = fakeProvider("call-adapter");
    const calls: string[] = [];
    const outcome = await createAgentLoopExecutor({
      provider: root.provider,
      buildTools: (_provider, _spec, _context, nestedRuntime) => [delegateTool(nestedRuntime)],
      resolveModelProvider: resolver({ "call-model": call }, calls)
    }).executeTask(await context({ subagentModelPolicy: { mode: "inherit" } }, {
      model: { execution: { ref: { providerId: "call-vendor", modelId: "call-model" } } }
    }));
    expect(outcome.kind).toBe("completed");
    expect(calls).toEqual(["call-vendor/call-model"]);
    expect(root.requests).toHaveLength(0);
    expect(call.rootRequests()).toBe(2);
    expect(call.memberRequests()).toBe(1);
    expect(result(outcome).model).toEqual({ providerId: "call-vendor", modelId: "call-model", layer: "call" });
    expect(result(outcome).subagentModel).toEqual({ providerId: "call-vendor", modelId: "call-model", policy: "inherit" });
  });

  it("inherit on a task model with no provider/model route records no made-up model ref", async () => {
    const root = fakeProvider("agent-adapter");
    const observed: ManagedRuntimeObservation[] = [];
    const outcome = await createAgentLoopExecutor({
      provider: root.provider,
      buildTools: (_provider, _spec, _context, nestedRuntime) => [delegateTool(nestedRuntime)],
      resolveModelProvider: () => { throw new Error("unexpected resolution"); },
      observations: { sink: { record: (observation) => observed.push(observation) } }
    }).executeTask(await context({ subagentModelPolicy: { mode: "inherit" } }));
    expect(outcome.kind).toBe("completed");
    expect(root.memberRequests()).toBe(1);
    expect(result(outcome)).not.toHaveProperty("subagentModel");
    const started = startedObservations(observed);
    expect(started).toHaveLength(1);
    expect(started[0]!.data).not.toHaveProperty("nestedModelProviderId");
    expect(started[0]!.data).not.toHaveProperty("nestedModelId");
  });

  it("without the new fields nothing is recorded and members run on the task's provider", async () => {
    const root = fakeProvider("agent-adapter");
    const observed: ManagedRuntimeObservation[] = [];
    const outcome = await createAgentLoopExecutor({
      provider: root.provider,
      buildTools: (_provider, _spec, _context, nestedRuntime) => [delegateTool(nestedRuntime)],
      observations: { sink: { record: (observation) => observed.push(observation) } }
    }).executeTask(await context());
    expect(outcome.kind).toBe("completed");
    expect(root.memberRequests()).toBe(1);
    expect(result(outcome)).not.toHaveProperty("subagentModel");
    const started = startedObservations(observed);
    expect(started).toHaveLength(1);
    expect(started[0]!.data).not.toHaveProperty("nestedModelProviderId");
    expect(started[0]!.data).not.toHaveProperty("nestedModelId");
  });

  it.each([
    ["inherit with an id", { subagentModelPolicy: { mode: "inherit" }, subagentModelId: FAST }],
    ["fixed without an id", { subagentModelPolicy: { mode: "fixed" } }],
    ["an unknown mode", { subagentModelPolicy: { mode: "random" } }],
    ["a non-object policy", { subagentModelPolicy: "fixed", subagentModelId: FAST }],
    ["an empty allowed list", { subagentModelPolicy: { mode: "allowed-list", modelIds: [] }, subagentModelId: FAST }],
    ["an allowed list with a blank entry", { subagentModelPolicy: { mode: "allowed-list", modelIds: [FAST, ""] }, subagentModelId: FAST }],
    ["an allowed list without modelIds", { subagentModelPolicy: { mode: "allowed-list" }, subagentModelId: FAST }],
    ["an allowed list with an entry longer than 200 characters", { subagentModelPolicy: { mode: "allowed-list", modelIds: [FAST, `vendor/${"m".repeat(200)}`] }, subagentModelId: FAST }],
    ["an allowed list with an entry with whitespace", { subagentModelPolicy: { mode: "allowed-list", modelIds: [FAST, "vendor/subagent deep"] }, subagentModelId: FAST }],
    ["an id with whitespace", { subagentModelPolicy: { mode: "fixed" }, subagentModelId: "vendor/subagent fast" }],
    ["an empty id", { subagentModelPolicy: { mode: "fixed" }, subagentModelId: "" }],
    ["a non-string id", { subagentModelPolicy: { mode: "fixed" }, subagentModelId: 7 }],
    ["an id longer than 200 characters", { subagentModelPolicy: { mode: "fixed" }, subagentModelId: `vendor/${"m".repeat(200)}` }],
    ["a bare id that is not a provider/model ref", { subagentModelPolicy: { mode: "fixed" }, subagentModelId: "subagent-fast" }]
  ] as const)("refuses %s as subagent_model_invalid before any model call", async (_name, fields) => {
    const root = fakeProvider("agent-adapter");
    const fast = fakeProvider("fast-adapter");
    const calls: string[] = [];
    const outcome = await createAgentLoopExecutor({
      provider: root.provider,
      buildTools: (_provider, _spec, _context, nestedRuntime) => [delegateTool(nestedRuntime)],
      resolveModelProvider: resolver({ "subagent-fast": fast }, calls)
    }).executeTask(await context(fields));
    expectDenied(outcome, "subagent_model_invalid");
    expect(calls).toEqual([]);
    expect(root.requests.length + fast.requests.length).toBe(0);
  });

  it.each([
    ["an unlisted id", { subagentModelPolicy: { mode: "allowed-list", modelIds: [FAST] }, subagentModelId: DEEP },
      `Subagent model "${DEEP}" is not in the allowed list: ${FAST}.`],
    ["no id while the task's model is unlisted", { subagentModelPolicy: { mode: "allowed-list", modelIds: [FAST, DEEP] } },
      `No subagentModelId was sent, so the parent's model "agent-vendor/agent-model" was checked and is not in subagentModelPolicy.modelIds (${FAST}, ${DEEP}). Send a listed subagentModelId or add the parent's model to the list.`]
  ] as const)("refuses %s as subagent_model_not_allowed before any model call", async (_name, fields, message) => {
    const root = fakeProvider("agent-adapter", { route: { providerId: "agent-vendor", endpointId: "default", modelId: "agent-model" } });
    const fast = fakeProvider("fast-adapter");
    const deep = fakeProvider("deep-adapter");
    const calls: string[] = [];
    const outcome = await createAgentLoopExecutor({
      provider: root.provider,
      buildTools: (_provider, _spec, _context, nestedRuntime) => [delegateTool(nestedRuntime)],
      resolveModelProvider: resolver({ "subagent-fast": fast, "subagent-deep": deep }, calls)
    }).executeTask(await context(fields));
    const reason = expectDenied(outcome, "subagent_model_not_allowed");
    expect(calls).toEqual([]);
    expect(root.requests.length + fast.requests.length + deep.requests.length).toBe(0);
    expect(reason).toBe(message);
  });

  it("gives each malformed subagent model field its own denial reason", async () => {
    const cases: ReadonlyArray<readonly [Record<string, unknown>, string]> = [
      [{ subagentModelPolicy: "fixed", subagentModelId: FAST }, "subagentModelPolicy must be an object, not an array, a null or a primitive value."],
      [{ subagentModelPolicy: { mode: "random" } }, "subagentModelPolicy.mode must be inherit, fixed or allowed-list."],
      [{ subagentModelPolicy: { mode: "allowed-list" }, subagentModelId: FAST }, "An allowed-list subagent model policy requires a modelIds array."],
      [{ subagentModelPolicy: { mode: "allowed-list", modelIds: [] }, subagentModelId: FAST }, "An allowed-list subagent model policy requires 1 to 100 modelIds; it sent 0."],
      [{ subagentModelPolicy: { mode: "allowed-list", modelIds: [FAST, 7] }, subagentModelId: FAST }, "subagentModelPolicy.modelIds[1] must be a string model ref."],
      [{ subagentModelPolicy: { mode: "allowed-list", modelIds: [FAST, ""] }, subagentModelId: FAST }, "subagentModelPolicy.modelIds[1] must not be empty."],
      [{ subagentModelPolicy: { mode: "allowed-list", modelIds: [`vendor/${"m".repeat(200)}`] }, subagentModelId: FAST }, "subagentModelPolicy.modelIds[0] must be at most 200 characters."],
      [{ subagentModelPolicy: { mode: "allowed-list", modelIds: ["vendor/subagent deep"] }, subagentModelId: FAST }, "subagentModelPolicy.modelIds[0] must not contain whitespace."],
      // eslint-disable-next-line no-sparse-arrays
      [{ subagentModelPolicy: { mode: "allowed-list", modelIds: [FAST, DEEP, , FAST] }, subagentModelId: FAST }, "subagentModelPolicy.modelIds[2] must be a string model ref."],
      [{ subagentModelId: 7 }, "subagentModelId must be a string model ref."],
      [{ subagentModelId: "" }, "subagentModelId must not be empty."],
      [{ subagentModelId: `vendor/${"m".repeat(200)}` }, "subagentModelId must be at most 200 characters."],
      [{ subagentModelId: "vendor/subagent fast" }, "subagentModelId must not contain whitespace."],
      [{ subagentModelId: "subagent-fast" }, "subagentModelId subagent-fast is not a canonical provider/model ref."],
      [{ subagentModelPolicy: { mode: "inherit" }, subagentModelId: FAST }, "subagentModelId cannot be sent with an inherit subagent model policy."],
      [{ subagentModelPolicy: { mode: "fixed" } }, "A fixed subagent model policy requires a subagentModelId."]
    ];
    const reasons: string[] = [];
    for (const [fields, expected] of cases) {
      const root = fakeProvider("agent-adapter");
      const outcome = await createAgentLoopExecutor({
        provider: root.provider,
        buildTools: (_provider, _spec, _context, nestedRuntime) => [delegateTool(nestedRuntime)],
        resolveModelProvider: () => { throw new Error("unexpected resolution"); }
      }).executeTask(await context(fields));
      const reason = expectDenied(outcome, "subagent_model_invalid");
      expect(reason, JSON.stringify(fields)).toBe(expected);
      expect(root.requests).toHaveLength(0);
      reasons.push(reason);
    }
    expect(new Set(reasons).size).toBe(cases.length);
  });

  it("refuses a chosen model that does not parse as a provider/model ref with its own reason, apart from the shape check", () => {
    const choice = chooseManagedSubagentModel({ policy: { mode: "fixed" }, modelId: "subagent-fast" }, "agent-vendor/agent-model");
    expect(choice).toEqual({
      kind: "denied",
      code: "subagent_model_invalid",
      reason: "The chosen subagent model subagent-fast does not parse as a provider/model ref, so the call layer cannot resolve it."
    });
  });

  it("a denial names the first five allowed models and counts the rest, not the whole list", async () => {
    const listed = Array.from({ length: 12 }, (_, index) => `vendor/listed-model-${String(index).padStart(2, "0")}`);
    const root = fakeProvider("agent-adapter");
    const calls: string[] = [];
    const outcome = await createAgentLoopExecutor({
      provider: root.provider,
      buildTools: (_provider, _spec, _context, nestedRuntime) => [delegateTool(nestedRuntime)],
      resolveModelProvider: resolver({}, calls)
    }).executeTask(await context({ subagentModelPolicy: { mode: "allowed-list", modelIds: listed }, subagentModelId: DEEP }));
    const reason = expectDenied(outcome, "subagent_model_not_allowed");
    expect(reason).toBe(`Subagent model "${DEEP}" is not in the allowed list: ${listed.slice(0, 5).join(", ")} and 7 more.`);
    for (const unnamed of listed.slice(5)) expect(reason).not.toContain(unnamed);
    expect(calls).toEqual([]);
    expect(root.requests).toHaveLength(0);
  });

  describe("a subagent pin shares the task model override's admission checks", () => {
    const DEEP_POLICY: ModelPolicy = { execution: { ref: { providerId: "vendor", modelId: "subagent-deep" } } };
    const cases: ReadonlyArray<readonly [string, string, () => Partial<AgentLoopExecutorOptions>, boolean]> = [
      ["blocked by the org policy", "model_blocked_by_policy", () => ({
        orgModelPolicy: { name: "allowed models", deniedModels: ["subagent-deep"] },
        resolveModelProvider: resolver({ "subagent-deep": fakeProvider("deep-adapter") })
      }), false],
      ["no host resolver", "model_override_unsupported", () => ({}), false],
      ["a resolver that cannot resolve it", "model_override_unsupported", () => ({ resolveModelProvider: () => undefined }), false],
      ["a strict deployment without a resolver route", "model_override_unrouted", () => ({
        routing: route("agent-adapter", "agent-model"),
        resolveModelProvider: resolver({ "subagent-deep": fakeProvider("deep-adapter") })
      }), true]
    ];
    it.each(cases)("%s", async (name, code, extra, strict) => {
      const run = async (fields: Record<string, unknown>, model?: ModelPolicy) => {
        const root = fakeProvider("agent-adapter");
        const outcome = await createAgentLoopExecutor({
          provider: root.provider,
          buildTools: (_provider, _spec, _context, nestedRuntime) => [delegateTool(nestedRuntime)],
          ...extra()
        }).executeTask(await context(fields, { ...(model !== undefined ? { model } : {}), strict }));
        return { outcome, root };
      };
      const asSubagent = await run({ subagentModelPolicy: { mode: "fixed" }, subagentModelId: DEEP });
      const asTask = await run({}, DEEP_POLICY);
      const subagentReason = expectDenied(asSubagent.outcome, code);
      const taskReason = expectDenied(asTask.outcome, code);
      expect(asSubagent.root.requests).toHaveLength(0);
      expect(asTask.root.requests).toHaveLength(0);
      if (code === "model_override_unsupported") {
        // The ordinary override was sent in the task input's `model` field, not `subagentModelId`.
        expect(taskReason).toMatch(/\bmodel\b/);
        expect(taskReason).not.toContain("subagentModelId");
        if (name === "no host resolver") {
          expect(subagentReason).toBe("The host does not support explicit subagentModelId overrides. Omit subagentModelId and use the inherit policy, or ask the host operator to enable overrides.");
        } else {
          expect(subagentReason).toBe(`The host cannot resolve subagentModelId "${DEEP}". Send a provider/model id that one of the host's model providers registers.`);
        }
      } else {
        expect(subagentReason).toBe(taskReason);
      }
    });
  });

  it("on a strictly routed deployment a routed subagent model runs the member on its own priced route", async () => {
    const root = fakeProvider("agent-adapter");
    const deep = fakeProvider("deep-adapter");
    const outcome = await createAgentLoopExecutor({
      provider: root.provider, routing: route("agent-adapter", "agent-model"),
      buildTools: (_provider, _spec, _context, nestedRuntime) => [delegateTool(nestedRuntime)],
      modelPriceTable: { "agent-adapter": PRICE },
      resolveModelProvider: () => ({ provider: deep.provider, routing: route("deep-adapter", "subagent-deep") })
    }).executeTask(await context({ subagentModelPolicy: { mode: "fixed" }, subagentModelId: DEEP }, { strict: true }));
    expect(outcome.kind).toBe("completed");
    expect(root.rootRequests()).toBe(2);
    expect(deep.memberRequests()).toBe(1);
    expect(result(outcome).subagentModel).toEqual({ providerId: "vendor", modelId: "subagent-deep", policy: "fixed" });
    expect(result(outcome).spend.costUsd).toBeCloseTo(3 * (40 + 10 * 4) / 1_000_000, 10);
    expect(result(outcome).modelRoutingReceipt).toMatchObject({
      model: "agent-model", providerId: "agent-adapter", taskId: "task-subagent",
      priceTable: { rates: [{ providerId: "agent-adapter", ...PRICE }] }
    });
    expect(result(outcome).subagentModelRoutingReceipt).toMatchObject({
      model: "subagent-deep", providerId: "deep-adapter", taskId: "task-subagent", processId: "process-subagent",
      priceTable: { rates: [{ providerId: "deep-adapter", ...PRICE }] }
    });
    expect(result(outcome).subagentModelRoutingReceipt?.integrity.hash).toMatch(/^[0-9a-f]{64}$/u);
  });

  describe("strict-route parity: the subagent model's route passes the task route's checks", () => {
    const strictRun = async (
      subagentRoute: ManagedModelRoutingConfiguration,
      extra: Partial<AgentLoopExecutorOptions> = {},
      options: { readonly hardLimits?: false } = {}
    ) => {
      const root = fakeProvider("agent-adapter");
      const deep = fakeProvider("deep-adapter");
      const outcome = await createAgentLoopExecutor({
        provider: root.provider, routing: route("agent-adapter", "agent-model"),
        buildTools: (_provider, _spec, _context, nestedRuntime) => [delegateTool(nestedRuntime)],
        resolveModelProvider: () => ({ provider: deep.provider, routing: subagentRoute }),
        ...extra
      }).executeTask(await context({ subagentModelPolicy: { mode: "fixed" }, subagentModelId: DEEP }, { strict: true, ...options }));
      return { outcome, root, deep };
    };

    it("refuses a route whose provider id is not the adapter members run on, before any model call", async () => {
      // The route's model matches the chosen subagent model; only the physical adapter id differs.
      const { outcome, root, deep } = await strictRun(route("other-adapter", "subagent-deep"));
      expect(outcome.kind).toBe("failed");
      expect(result(outcome)).toMatchObject({
        failureCode: "budget_exceeded",
        failureReason: "Configured managed model route does not match the physical provider adapter."
      });
      expect(result(outcome)).not.toHaveProperty("subagentModelRoutingReceipt");
      expect(root.requests.length + deep.requests.length).toBe(0);
    });

    it("refuses a route whose model is not the chosen subagent model, before any model call", async () => {
      const { outcome, root, deep } = await strictRun(route("deep-adapter", "subagent-fast"));
      expect(outcome.kind).toBe("failed");
      expect(result(outcome)).toMatchObject({
        failureCode: "budget_exceeded",
        failureReason: "The subagent model route does not match the chosen subagent model."
      });
      expect(root.requests.length + deep.requests.length).toBe(0);
    });

    it("refuses a subagent route without per-task hard limits as model_override_unrouted, like the task's override", async () => {
      const { outcome, root, deep } = await strictRun(route("deep-adapter", "subagent-deep"), {}, { hardLimits: false });
      expect(outcome.kind).toBe("denied");
      expect(result(outcome)).toMatchObject({
        status: "denied", failureCode: "model_override_unrouted",
        failureReason: "The routed subagent model requires per-task hard limits.", spend: { costUsd: 0, tokens: 0 }
      });
      expect(result(outcome)).not.toHaveProperty("subagentModelRoutingReceipt");
      expect(root.requests.length + deep.requests.length).toBe(0);
    });

    it("a route's rate overrides a modelPriceTable rate for the same provider", async () => {
      const { outcome, deep } = await strictRun(route("deep-adapter", "subagent-deep"), {
        modelPriceTable: { "agent-adapter": PRICE, "deep-adapter": { inputPerMillionUsd: 1000, outputPerMillionUsd: 1000 } }
      });
      expect(outcome.kind).toBe("completed");
      expect(deep.memberRequests()).toBe(1);
      expect(result(outcome).spend.costUsd).toBeCloseTo(3 * (40 + 10 * 4) / 1_000_000, 10);
    });

    it("the task's route may price the subagent's adapter at the same rate", async () => {
      const { outcome } = await strictRun(route("deep-adapter", "subagent-deep"), {
        routing: { ...route("agent-adapter", "agent-model"), priceTable: { "agent-adapter": PRICE, "deep-adapter": PRICE } }
      });
      expect(outcome.kind).toBe("completed");
      expect(result(outcome).spend.costUsd).toBeCloseTo(3 * (40 + 10 * 4) / 1_000_000, 10);
    });

    it.each([
      ["the task's route", { "agent-adapter": PRICE, "deep-adapter": { inputPerMillionUsd: 2, outputPerMillionUsd: 4 } }, { "deep-adapter": PRICE }],
      ["the subagent's route", { "agent-adapter": PRICE }, { "deep-adapter": PRICE, "agent-adapter": { inputPerMillionUsd: 1, outputPerMillionUsd: 8 } }]
    ] as const)("refuses a provider that %s prices at a different rate, before any model call: neither route wins", async (_name, taskTable, subagentTable) => {
      const clashing = Object.keys(taskTable).find((id) => Object.hasOwn(subagentTable, id));
      const { outcome, root, deep } = await strictRun(
        { ...route("deep-adapter", "subagent-deep"), priceTable: subagentTable },
        { routing: { ...route("agent-adapter", "agent-model"), priceTable: taskTable } }
      );
      expect(outcome.kind).toBe("failed");
      expect(result(outcome)).toMatchObject({
        failureCode: "budget_exceeded",
        failureReason: `The subagent model route and the task's route give provider ${clashing} different rates.`
      });
      expect(result(outcome)).not.toHaveProperty("subagentModelRoutingReceipt");
      expect(root.requests.length + deep.requests.length).toBe(0);
    });
  });

  it("allowed-list without an id refuses as subagent_model_invalid when the task's model has no provider/model route", async () => {
    const root = fakeProvider("agent-adapter");
    const outcome = await createAgentLoopExecutor({
      provider: root.provider,
      buildTools: (_provider, _spec, _context, nestedRuntime) => [delegateTool(nestedRuntime)],
      resolveModelProvider: () => { throw new Error("unexpected resolution"); }
    }).executeTask(await context({ subagentModelPolicy: { mode: "allowed-list", modelIds: ["agent-adapter/agent-adapter", FAST] } }));
    expect(expectDenied(outcome, "subagent_model_invalid")).toContain("subagentModelId");
    expect(root.requests).toHaveLength(0);
  });
});

describe("managed nested runtime: the subagent model in the recovery fingerprint", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });
  const store = () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-subagent-model-fingerprint-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    return new FileOmegaDurableTaskJournalStore(path.join(root, "journal.json"));
  };
  const input: ManagedNestedAgentRunInput = {
    agentId: "alpha", name: "alpha", instructions: "Inspect.", input: "Inspect alpha.", toolNames: ["read"], sessionId: "session-alpha"
  };
  const out = (run: ManagedNestedAgentRunInput): RunOutput => ({
    id: `run-${run.agentId}`, agentId: run.agentId, sessionId: run.sessionId, content: "done",
    messages: [], toolResults: [], learningItems: [], memoriesWritten: [], traceId: "trace"
  });
  const fingerprint = async (model?: { providerId: string; modelId: string }) => {
    const journal = store();
    const seen: ManagedNestedAgentRunInput[] = [];
    const runtime = createBoundedManagedNestedAgentRuntime({
      maxConcurrentRuns: 1,
      checkpointAuthority: { store: journal, tenantId: "t", runId: "r" },
      ...(model !== undefined ? { model } : {}),
      execute: async (run) => { seen.push(run); return out(run); }
    });
    await runtime.run(input);
    const [record] = await journal.list({});
    return { fingerprint: (record!.input as { requestFingerprint: string }).requestFingerprint, seen };
  };

  it("is byte-identical to today's when no subagent model is set", async () => {
    const { fingerprint: value, seen } = await fingerprint();
    expect(value).toBe("9608569c4c40f2aa81fd6de29e12bb1142ef15bc530b95dc496576045a122cb1");
    expect(seen[0]).not.toHaveProperty("model");
  });

  it("includes the model when one is set, and the member run carries it", async () => {
    const without = await fingerprint();
    const fast = await fingerprint({ providerId: "vendor", modelId: "subagent-fast" });
    const deep = await fingerprint({ providerId: "vendor", modelId: "subagent-deep" });
    expect(fast.fingerprint).not.toBe(without.fingerprint);
    expect(fast.fingerprint).not.toBe(deep.fingerprint);
    expect(fast.seen[0]?.model).toEqual({ providerId: "vendor", modelId: "subagent-fast" });
  });

  it("a caller-supplied model is not honoured: the scheduler's model is authoritative", async () => {
    const journal = store();
    const seen: ManagedNestedAgentRunInput[] = [];
    const runtime = createBoundedManagedNestedAgentRuntime({
      maxConcurrentRuns: 1,
      checkpointAuthority: { store: journal, tenantId: "t", runId: "r" },
      execute: async (run) => { seen.push(run); return out(run); }
    });
    await runtime.run({ ...input, model: { providerId: "vendor", modelId: "subagent-deep" } });
    expect(seen[0]).not.toHaveProperty("model");
  });
});

describe("(3) strict route attestation against the model declared by the physical adapter", () => {
  const declaration = (modelId: string) => ({ providerId: "vendor", modelId, endpointId: "default" });
  async function strictRouteRun(memberDeclaration: Partial<ModelProvider>, rootDeclaration: Partial<ModelProvider> = {}) {
    const root = fakeProvider("agent-adapter", rootDeclaration);
    const deep = fakeProvider("deep-adapter", memberDeclaration);
    const outcome = await createAgentLoopExecutor({
      provider: root.provider, routing: route("agent-adapter", "agent-model"),
      buildTools: (_provider, _spec, _context, nestedRuntime) => [delegateTool(nestedRuntime)],
      resolveModelProvider: () => ({ provider: deep.provider, routing: route("deep-adapter", "subagent-deep") })
    }).executeTask(await context({ subagentModelPolicy: { mode: "fixed" }, subagentModelId: DEEP }, { strict: true }));
    return { outcome, root, deep };
  }

  it.each([
    ["route.modelId", { route: declaration("subagent-fast") }],
    ["requestModel", { requestModel: "subagent-fast" }]
  ] as const)("(3) strict member routing refuses a different %s under the same adapter id", async (_source, memberDeclaration) => {
    const { outcome, root, deep } = await strictRouteRun(memberDeclaration);
    const reply = result(outcome);
    expect(outcome.kind, `strict routing attested ${reply.subagentModelRoutingReceipt?.model} for ${deep.provider.id}, which declares subagent-fast`).toBe("failed");
    expect(reply.failureCode).toBe("budget_exceeded");
    expect(reply.failureReason).toMatch(/model.*(?:physical|adapter|declared)|(?:physical|adapter|declared).*model/iu);
    expect(reply).not.toHaveProperty("subagentModelRoutingReceipt");
    expect(root.requests.length + deep.requests.length).toBe(0);
  });

  it("(3) strict root routing refuses a different model under the same adapter id", async () => {
    const { outcome, root, deep } = await strictRouteRun({ route: declaration("subagent-deep") }, { route: declaration("other-model") });
    const reply = result(outcome);
    expect(outcome.kind, `strict routing attested ${reply.modelRoutingReceipt?.model} for ${root.provider.id}, which declares other-model`).toBe("failed");
    expect(reply.failureCode).toBe("budget_exceeded");
    expect(reply.failureReason).toMatch(/model.*(?:physical|adapter|declared)|(?:physical|adapter|declared).*model/iu);
    expect(reply).not.toHaveProperty("modelRoutingReceipt");
    expect(root.requests.length + deep.requests.length).toBe(0);
  });

  it("(3) guard: accepted strict receipts attest the models declared by the adapters", async () => {
    const { outcome, root, deep } = await strictRouteRun({ requestModel: "subagent-deep" }, { route: declaration("agent-model") });
    expect(outcome.kind).toBe("completed");
    expect(root.rootRequests()).toBe(2);
    expect(deep.memberRequests()).toBe(1);
    expect(result(outcome).modelRoutingReceipt).toMatchObject({ model: root.provider.route!.modelId, providerId: root.provider.id });
    expect(result(outcome).subagentModelRoutingReceipt).toMatchObject({ model: deep.provider.requestModel, providerId: deep.provider.id });
  });

  it("(3) guard: the canonical route declaration takes precedence over the wire request model", async () => {
    const { outcome } = await strictRouteRun(
      { route: declaration("subagent-deep"), requestModel: "member-wire-alias" },
      { route: declaration("agent-model"), requestModel: "root-wire-alias" }
    );
    expect(outcome.kind).toBe("completed");
    expect(result(outcome).modelRoutingReceipt?.model).toBe("agent-model");
    expect(result(outcome).subagentModelRoutingReceipt?.model).toBe("subagent-deep");
  });
});

describe("(8) all managed allow-list entries must be canonical refs", () => {
  it("(8) an unselected malformed entry is refused as subagent_model_invalid", async () => {
    const root = fakeProvider("agent-adapter");
    const fast = fakeProvider("fast-adapter");
    const resolve = vi.fn(() => fast.provider);
    const outcome = await createAgentLoopExecutor({
      provider: root.provider,
      buildTools: (_provider, _spec, _context, nestedRuntime) => [delegateTool(nestedRuntime)],
      resolveModelProvider: resolve
    }).executeTask(await context({ subagentModelPolicy: { mode: "allowed-list", modelIds: [FAST, "bare-id"] }, subagentModelId: FAST }));

    expect(outcome.kind, "the unselected entry bare-id is not a canonical provider/model ref").toBe("denied");
    const reason = expectDenied(outcome, "subagent_model_invalid");
    expect(reason).toContain("subagentModelPolicy.modelIds[1]");
    expect(reason).toMatch(/provider\/model|canonical.*ref/iu);
    expect(resolve).not.toHaveBeenCalled();
    expect(root.requests.length + fast.requests.length).toBe(0);
  });
});

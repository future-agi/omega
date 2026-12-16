/**
 * Per-subagent model choice on the managed (agent-loop) path when the host configures fallback providers:
 * real managed loop, in-process fake providers, no network. A member under a fixed or allowed-list choice
 * runs only on a model the choice admits, and the task's result names the model that served its members.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createDelegateSocietyTool } from "./delegate-society-tool.js";
import { createProviderFailover, OMEGA_ROUTE_FAILOVER_PROTOCOL } from "./harness-os/device/failover.js";
import type { MemoryEvent } from "./harness-os-memory-event-log.js";
import { createAgentLoopExecutor, type AgentLoopExecutorOptions } from "./harness-os/managed/agent-loop/executor.js";
import { createManagedSocietyWorker } from "./harness-os/managed/agent-loop/index.js";
import type { ManagedNestedAgentRunInput, ManagedNestedAgentRuntime } from "./harness-os/managed/agent-loop/nested-runtime.js";
import { createManagedAgentSpec } from "./harness-os/managed/spec.js";
import {
  OMEGA_AGENT_TASK_PROTOCOL,
  OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
  type ExecutorOutcome,
  type ManagedTaskExecutionContext,
  type ManagedTaskRecord,
  type ManagedTaskResult
} from "./harness-os/managed/types.js";
import { InMemoryModelResponseCache, withModelResponseCache } from "./model-response-cache.js";
import { createRetryingModelProvider, type ModelRetryOptions } from "./model-retry.js";
import { createMockDecompositionProvider, runSociety } from "./society-runtime.js";
import { runSocietyTree } from "./society-tree.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import type { ModelProvider, ModelRequest, ModelResponse, ToolDefinition, TraceEvent } from "./types.js";

vi.mock("./model-retry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./model-retry.js")>();
  return {
    ...actual,
    createRetryingModelProvider: (provider: ModelProvider, options: ModelRetryOptions = {}) =>
      actual.createRetryingModelProvider(provider, { ...options, sleep: async () => {} })
  };
});
// The run's own transient retry (on by default) resends a failed call after a 2 to 20 s wait on the real clock,
// which outlasts the 5 s test timeout. Its resends stay; only the wait is instant, as for the transport retry above.
vi.mock("./model-transient-retry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./model-transient-retry.js")>();
  return {
    ...actual,
    resolveRuntimeModelRetryOptions: (...args: Parameters<typeof actual.resolveRuntimeModelRetryOptions>) =>
      ({ ...actual.resolveRuntimeModelRetryOptions(...args), sleep: async () => {} })
  };
});

const scratch: string[] = [];
afterEach(async () => {
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const MEMBER = "member-one";
const USAGE = { inputTokens: 40, outputTokens: 10, totalTokens: 50 };
const PRIMARY = { providerId: "agent-vendor", modelId: "agent-model" } as const;
const BACKUP = { providerId: "backup-vendor", modelId: "backup-model" } as const;
const FAST = "vendor/subagent-fast";
const FAST_ROUTE = { providerId: "vendor", modelId: "subagent-fast" } as const;
const ref = (model: { readonly providerId: string; readonly modelId: string }) => `${model.providerId}/${model.modelId}`;

/** Which of a fake's calls fail hard: none, member calls only, or every call. */
type Outage = "none" | "members" | "all";

interface Fake {
  readonly provider: ModelProvider;
  readonly route?: { readonly providerId: string; readonly modelId: string };
  readonly requests: ModelRequest[];
  /** Member calls that reached this fake, answered or not. */
  readonly memberRequests: () => number;
  /** Member calls this fake answered. */
  readonly memberServed: () => number;
  readonly answeredMemberRequests: readonly ModelRequest[];
  readonly rootRequests: () => number;
}

/** A transient upstream failure: the same-provider retry exhausts on it and the failover treats it as hard. */
const outageError = (id: string) => Object.assign(new Error(`${id} upstream overloaded (503)`), { status: 503 });

/** A root turn delegates once, then answers; any member request is answered directly unless the fake is down. */
function fakeProvider(
  id: string,
  options: {
    readonly route?: { readonly providerId: string; readonly modelId: string };
    readonly outage?: Outage;
    readonly memberResponse?: (request: ModelRequest) => ModelResponse | undefined;
    readonly rootResponse?: (turn: number) => ModelResponse | undefined;
  } = {}
): Fake {
  const requests: ModelRequest[] = [];
  let rootCalls = 0;
  const answeredMemberRequests: ModelRequest[] = [];
  const outage = options.outage ?? "none";
  const isMember = (request: ModelRequest) => request.agent.id.includes(MEMBER);
  const provider: ModelProvider = {
    id,
    supports: ["text"],
    honorsMaxOutputTokens: true,
    billing: "paid",
    hardBudget: { estimateInputTokens: () => 100 },
    ...(options.route !== undefined ? { route: { ...options.route, endpointId: "default" } } : {}),
    async generate(request): Promise<ModelResponse> {
      requests.push(request);
      const member = isMember(request);
      if (outage === "all" || (outage === "members" && member)) throw outageError(id);
      if (member) {
        const response = options.memberResponse?.(request);
        answeredMemberRequests.push(request);
        return response ?? { content: `member finding from ${id}`, usage: USAGE };
      }
      rootCalls += 1;
      const rootResponse = options.rootResponse?.(rootCalls);
      if (rootResponse !== undefined) return rootResponse;
      if (rootCalls === 1) {
        return { content: "", toolCalls: [{ id: "call-delegate", name: "fixture_delegate", arguments: {} }], usage: USAGE };
      }
      return { content: "The task is complete.", usage: USAGE };
    }
  };
  return {
    provider,
    ...(options.route !== undefined ? { route: options.route } : {}),
    requests,
    memberRequests: () => requests.filter(isMember).length,
    memberServed: () => answeredMemberRequests.length,
    answeredMemberRequests,
    rootRequests: () => requests.filter((request) => !isMember(request)).length
  };
}

function delegateTool(nestedRuntime: ManagedNestedAgentRuntime, toolNames: string[] = []): ToolDefinition {
  return {
    name: "fixture_delegate",
    description: "Delegate to one member.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: async () => {
      const output = await nestedRuntime.run({
        agentId: MEMBER, name: "Member one", instructions: "Look into it.", input: "Look into it.",
        toolNames, sessionId: `society:sub-1:${MEMBER}`
      });
      return { member: typeof output.content === "string" ? output.content : JSON.stringify(output.content) };
    }
  };
}

const MODEL_TOOL = "fixture_model_tool";
const MODEL_TOOL_PROMPT = "Answer the member's helper request.";
const isModelToolRequest = (request: ModelRequest) => request.messages.some((message) => message.content === MODEL_TOOL_PROMPT);

function callModelTool(request: ModelRequest): ModelResponse | undefined {
  if (!request.tools.some((tool) => tool.name === MODEL_TOOL) || request.messages.some((message) => message.role === "tool")) {
    return undefined;
  }
  return { content: "", toolCalls: [{ id: "call-model-tool", name: MODEL_TOOL, arguments: {} }], usage: USAGE };
}

function memberModelTool(provider: ModelProvider, calls: string[], streamed?: ModelResponse[], streamCalls = 1): ToolDefinition {
  return {
    name: MODEL_TOOL,
    description: "Ask a model for a helper answer.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnly: true, approval: { mode: "never" } },
    execute: async (_input, { agent }) => {
      calls.push(agent.id);
      const request: ModelRequest = {
        agent, messages: [{ role: "user", content: MODEL_TOOL_PROMPT }], tools: [], modalities: ["text"]
      };
      if (streamed !== undefined) {
        if (provider.stream === undefined) throw new Error("fixture tool expected streaming");
        for (let call = 0; call < streamCalls; call += 1) {
          for await (const event of provider.stream(request)) {
            if (event.kind === "model.stream.completed" && event.response !== undefined) streamed.push(event.response);
          }
        }
        const content = streamed.at(-1)?.content ?? "";
        return { answer: typeof content === "string" ? content : JSON.stringify(content) };
      }
      const response = await provider.generate(request);
      return { answer: typeof response.content === "string" ? response.content : JSON.stringify(response.content) };
    }
  };
}

function traceData(events: readonly TraceEvent[], kind: string) {
  return events.filter((event) => event.kind === kind).map((event) => event.data);
}

async function context(fields: Record<string, unknown> = {}): Promise<ManagedTaskExecutionContext> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "omega-subagent-model-fallback-"));
  scratch.push(rootDir);
  const task = {
    protocol: OMEGA_AGENT_TASK_PROTOCOL, id: "task-subagent", agentId: "subagent-agent", ownerAccountId: "account-subagent",
    title: "Subagent model", status: "running",
    input: { kind: "agent-goal", goal: "Delegate, then answer.", ...fields },
    lineage: { protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL, treeId: "tree", rootTaskId: "task-subagent", nodeId: "root", kind: "root", depth: 0, childOrdinal: 0, path: ["root"] },
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), stepResults: [], spend: { costUsd: 0, tokens: 0 }
  } as unknown as ManagedTaskRecord;
  const spec = createManagedAgentSpec({
    id: task.agentId, name: "Subagent model", purpose: "Hermetic fixture.", accountId: "account-subagent",
    memoryScope: { protocol: "omega-memory-scope-ref/v0", id: "scope", scope: "process", agentId: task.agentId },
    sandboxPolicy: { kind: "local" }, approvalPolicy: { riskyActions: "deny" }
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

function result(outcome: ExecutorOutcome): ManagedTaskResult {
  if (outcome.kind === "awaiting_approval") throw new Error("unexpected approval");
  return outcome.result;
}

/**
 * The result's subagentModel names a model whose fake answered at least one member call: a model that served
 * no member is not reported as the one that did.
 */
function expectReportedSubagentModelServed(outcome: ExecutorOutcome, fakes: readonly Fake[]): void {
  const reported = result(outcome).subagentModel;
  if (reported === undefined) return;
  const serving = fakes.find((fake) => fake.route !== undefined && ref(fake.route) === ref(reported));
  expect(
    serving?.memberServed() ?? 0,
    `subagentModel reports ${ref(reported)}, which answered no member call`
  ).toBeGreaterThan(0);
}

function executor(
  primary: Fake,
  fallbacks: readonly Fake[],
  extra: Partial<AgentLoopExecutorOptions> = {}
) {
  return createAgentLoopExecutor({
    provider: primary.provider,
    fallbackProviders: fallbacks.map((fake) => fake.provider),
    buildTools: (_provider, _spec, _context, nestedRuntime) => [delegateTool(nestedRuntime)],
    resolveModelProvider: () => { throw new Error("unexpected resolution"); },
    ...extra
  });
}

describe("managed executor: an allowed-list member on a failed primary with host fallback providers", () => {
  it.each([
    ["the primary fails hard on member calls", "members"],
    ["the primary fails hard on every call", "all"]
  ] as const)("allowed-list without an id: an off-list fallback serves no member call when %s", async (_name, outage) => {
    const primary = fakeProvider("agent-adapter", { route: PRIMARY, outage });
    const offList = fakeProvider("backup-adapter", { route: BACKUP });
    const outcome = await executor(primary, [offList]).executeTask(
      await context({ subagentModelPolicy: { mode: "allowed-list", modelIds: [ref(PRIMARY)] } })
    );
    expect(primary.memberServed()).toBe(0);
    expect(offList.memberRequests(), "an off-list fallback provider received a member call").toBe(0);
    expect(offList.memberServed()).toBe(0);
    expectReportedSubagentModelServed(outcome, [primary, offList]);
  });

  it("allowed-list without an id: a member on a listed fallback is reported as served by that fallback", async () => {
    const primary = fakeProvider("agent-adapter", { route: PRIMARY, outage: "members" });
    const listed = fakeProvider("backup-adapter", { route: BACKUP });
    const outcome = await executor(primary, [listed]).executeTask(
      await context({ subagentModelPolicy: { mode: "allowed-list", modelIds: [ref(PRIMARY), ref(BACKUP)] } })
    );
    expect(primary.memberServed()).toBe(0);
    if (listed.memberServed() > 0) {
      // Failover to a listed model: the result names the model that served the member.
      expect(result(outcome).subagentModel).toEqual({ ...BACKUP, policy: "allowed-list" });
    } else {
      // No failover for members: the listed fallback received no member call.
      expect(listed.memberRequests()).toBe(0);
    }
    expectReportedSubagentModelServed(outcome, [primary, listed]);
  });
});

describe("managed executor: host tools and the subagent pin", () => {
  it.each([
    ["allowed-list without an id", { subagentModelPolicy: { mode: "allowed-list", modelIds: [ref(PRIMARY)] } }, false],
    ["fixed with an id", { subagentModelPolicy: { mode: "fixed" }, subagentModelId: FAST }, true]
  ] as const)("%s: a member's approval-free host tool cannot call an off-list fallback", async (_name, fields, fixed) => {
    const primary = fakeProvider("agent-adapter", {
      route: PRIMARY,
      memberResponse: (request) => {
        if (fixed || isModelToolRequest(request)) throw outageError("agent-adapter");
        return callModelTool(request);
      }
    });
    const offList = fakeProvider("backup-adapter", { route: BACKUP });
    const fast = fakeProvider("fast-adapter", { route: FAST_ROUTE, memberResponse: callModelTool });
    const calls: string[] = [];
    const outcome = await executor(primary, [offList], {
      buildTools: (provider, _spec, _context, nestedRuntime) => [
        delegateTool(nestedRuntime, [MODEL_TOOL]), memberModelTool(provider, calls)
      ],
      resolveModelProvider: () => fast.provider
    }).executeTask(await context(fields));

    expect(outcome.kind).toBe("completed");
    expect(calls).toEqual([expect.stringContaining(MEMBER)]);
    expect(offList.memberRequests(), "the member tool dispatched to an off-list fallback").toBe(0);
    expect((fixed ? fast : primary).requests.some(isModelToolRequest)).toBe(true);
    const reported = result(outcome).subagentModel;
    if (reported !== undefined) expect(ref(reported)).toBe(fixed ? FAST : ref(PRIMARY));
  });

  it.each([true, false])("a member's host tool streams on the fixed model (native stream: %s)", async (nativeStream) => {
    const primary = fakeProvider("agent-adapter", { route: PRIMARY, outage: "members" });
    primary.provider.stream = async function* (request) {
      yield { kind: "model.stream.completed", response: await primary.provider.generate(request) };
    };
    const offList = fakeProvider("backup-adapter", { route: BACKUP });
    const fast = fakeProvider("fast-adapter", { route: FAST_ROUTE, memberResponse: callModelTool });
    const stream = vi.fn(async function* (request: ModelRequest) {
      yield { kind: "model.stream.completed" as const, response: await fast.provider.generate(request) };
    });
    if (nativeStream) fast.provider.stream = stream;
    const calls: string[] = [];
    const streamed: ModelResponse[] = [];
    const outcome = await executor(primary, [offList], {
      buildTools: (provider, _spec, _context, nestedRuntime) => [
        delegateTool(nestedRuntime, [MODEL_TOOL]), memberModelTool(provider, calls, streamed)
      ],
      resolveModelProvider: () => fast.provider
    }).executeTask(await context({ subagentModelPolicy: { mode: "fixed" }, subagentModelId: FAST }));

    expect(outcome.kind).toBe("completed");
    expect(calls).toEqual([expect.stringContaining(MEMBER)]);
    expect(offList.memberRequests()).toBe(0);
    expect(fast.requests.filter(isModelToolRequest)).toHaveLength(1);
    expect(stream.mock.calls.filter(([request]) => isModelToolRequest(request))).toHaveLength(nativeStream ? 1 : 0);
    expect(streamed).toEqual([expect.objectContaining({ content: "member finding from fast-adapter" })]);
  });

  it("a root host tool keeps the task's fallback route when members are pinned", async () => {
    const primary = fakeProvider("agent-adapter", { route: PRIMARY, outage: "all" });
    const backup = fakeProvider("backup-adapter", { route: BACKUP });
    const fast = fakeProvider("fast-adapter", { route: FAST_ROUTE });
    const outcome = await executor(primary, [backup], {
      buildTools: (provider, _spec, _context, nestedRuntime) => {
        const delegate = delegateTool(nestedRuntime);
        return [{
          ...delegate,
          async execute(input, toolContext) {
            await provider.generate({
              agent: toolContext.agent, messages: [{ role: "user", content: MODEL_TOOL_PROMPT }],
              tools: [], modalities: ["text"]
            });
            return delegate.execute(input, toolContext);
          }
        }];
      },
      resolveModelProvider: () => fast.provider
    }).executeTask(await context({ subagentModelPolicy: { mode: "fixed" }, subagentModelId: FAST }));

    expect(outcome.kind).toBe("completed");
    expect(backup.requests.filter(isModelToolRequest)).toHaveLength(1);
    expect(backup.memberRequests()).toBe(0);
    expect(fast.rootRequests()).toBe(0);
    expect(fast.memberServed()).toBe(1);
  });

  it("fixed with an id: a member's host tool cannot report the root model as the subagent model", async () => {
    const primary = fakeProvider("agent-adapter", { route: PRIMARY });
    const fast = fakeProvider("fast-adapter", {
      route: FAST_ROUTE,
      memberResponse: (request) => {
        // The next member turn fails, so no later success can hide attribution from the tool call.
        if (request.messages.some((message) => message.role === "tool")) throw new Error("fixture member follow-up failed");
        return callModelTool(request);
      }
    });
    const calls: string[] = [];
    const outcome = await executor(primary, [], {
      buildTools: (provider, _spec, _context, nestedRuntime) => [
        delegateTool(nestedRuntime, [MODEL_TOOL]), memberModelTool(provider, calls)
      ],
      resolveModelProvider: () => fast.provider
    }).executeTask(await context({ subagentModelPolicy: { mode: "fixed" }, subagentModelId: FAST }));

    expect(outcome.kind).toBe("completed");
    expect(calls).toEqual([expect.stringContaining(MEMBER)]);
    expect(fast.requests.some((request) => request.messages.some((message) => message.role === "tool"))).toBe(true);
    expect(result(outcome).model).toMatchObject(PRIMARY);
    const reported = result(outcome).subagentModel;
    if (reported !== undefined) {
      expect(reported, "a member's host tool attributed its response to the root model").toEqual({ ...FAST_ROUTE, policy: "fixed" });
    }
  });

  it.each([
    ["fixed with an id", { subagentModelPolicy: { mode: "fixed" }, subagentModelId: FAST }, "fixed"],
    ["allowed-list with an id", { subagentModelPolicy: { mode: "allowed-list", modelIds: [ref(PRIMARY), FAST] }, subagentModelId: FAST }, "allowed-list"]
  ] as const)("%s: a member run from a host tool goes to the subagent provider, not the provider handed to buildTools", async (_name, fields, policy) => {
    const primary = fakeProvider("agent-adapter", { route: PRIMARY });
    const backup = fakeProvider("backup-adapter", { route: BACKUP });
    const fast = fakeProvider("fast-adapter");
    const handed: ModelProvider[] = [];
    const outcome = await executor(primary, [backup], {
      buildTools: (provider, _spec, _context, nestedRuntime) => {
        handed.push(provider);
        return [delegateTool(nestedRuntime)];
      },
      resolveModelProvider: (selection) => selection.ref.modelId === "subagent-fast" ? fast.provider : undefined
    }).executeTask(await context(fields));
    expect(outcome.kind).toBe("completed");
    expect(handed).toHaveLength(1);
    expect(handed[0]!.id).toBe(primary.provider.id);
    expect(handed[0]).not.toBe(fast.provider);
    expect(fast.memberRequests()).toBe(1);
    expect(fast.rootRequests()).toBe(0);
    expect(primary.memberRequests()).toBe(0);
    expect(backup.requests).toHaveLength(0);
    expect(result(outcome).subagentModel).toEqual({ providerId: "vendor", modelId: "subagent-fast", policy });
  });

  it("fixed with an id: a delegate_to_society tool built on the provider handed to buildTools runs no member on the task's provider", async () => {
    const society = societyFakes();
    const root = society.fake("agent-adapter", { route: PRIMARY });
    const fast = fakeProvider("fast-adapter");
    await createAgentLoopExecutor({
      provider: root.provider,
      buildTools: (provider) => [societyTool(provider)],
      resolveModelProvider: (selection) => selection.ref.modelId === "subagent-fast" ? fast.provider : undefined
    }).executeTask(await context({ subagentModelPolicy: { mode: "fixed" }, subagentModelId: FAST }));
    expect(root.memberAgentIds(), "society members ran on the task's provider under a fixed subagent model").toEqual([]);
  });

  it("allowed-list without an id: a delegate_to_society tool built on the provider handed to buildTools runs no member on an off-list fallback", async () => {
    const society = societyFakes();
    const primary = society.fake("agent-adapter", { route: PRIMARY, outage: "members" });
    const offList = society.fake("backup-adapter", { route: BACKUP });
    await createAgentLoopExecutor({
      provider: primary.provider,
      fallbackProviders: [offList.provider],
      buildTools: (provider) => [societyTool(provider)],
      resolveModelProvider: () => { throw new Error("unexpected resolution"); }
    }).executeTask(await context({ subagentModelPolicy: { mode: "allowed-list", modelIds: [ref(PRIMARY)] } }));
    expect(primary.memberServed()).toBe(0);
    expect(offList.memberAgentIds(), "society members ran on an off-list fallback provider").toEqual([]);
  });
});

describe("managed executor: a delegate_to_society tool whose members run through the nested runtime", () => {
  const SUBAGENT = { providerId: "vendor", modelId: "subagent-fast" } as const;
  it.each([
    ["fixed with an id", { subagentModelPolicy: { mode: "fixed" }, subagentModelId: FAST }, "fixed", "fast"],
    ["allowed-list with an id", { subagentModelPolicy: { mode: "allowed-list", modelIds: [ref(PRIMARY), FAST] }, subagentModelId: FAST }, "allowed-list", "fast"],
    ["allowed-list without an id", { subagentModelPolicy: { mode: "allowed-list", modelIds: [ref(PRIMARY)] } }, "allowed-list", "primary"]
  ] as const)("%s: the task completes and the members run on the subagent model", async (_name, fields, policy, serving) => {
    const society = societyFakes();
    const primary = society.fake("agent-adapter", { route: PRIMARY });
    const backup = society.fake("backup-adapter", { route: BACKUP });
    const fast = society.fake("fast-adapter", { route: SUBAGENT });
    const outcome = await createAgentLoopExecutor({
      provider: primary.provider,
      fallbackProviders: [backup.provider],
      buildTools: (provider, _spec, _context, nestedRuntime) => [nestedSocietyTool(provider, nestedRuntime)],
      resolveModelProvider: (selection) => selection.ref.modelId === "subagent-fast" ? fast.provider : undefined
    }).executeTask(await context(fields));
    expect(outcome.kind).toBe("completed");
    const member = serving === "fast" ? fast : primary;
    const other = serving === "fast" ? primary : fast;
    expect(member.memberServed(), "no member ran on the subagent model").toBeGreaterThan(0);
    expect(other.memberAgentIds()).toEqual([]);
    expect(backup.memberAgentIds()).toEqual([]);
    expect(result(outcome).subagentModel).toEqual({ ...(serving === "fast" ? SUBAGENT : PRIMARY), policy });
  });

  it("pins ask, delegate, and review replies to the member model", async () => {
    const society = societyFakes();
    const primary = society.fake("agent-adapter", { route: PRIMARY });
    const fast = society.fake("fast-adapter", { route: SUBAGENT });
    const replies: string[] = [];
    const outcome = await createAgentLoopExecutor({
      provider: primary.provider,
      buildTools: (provider, _spec, _context, nestedRuntime) => [createDelegateSocietyTool({
        approval: { mode: "never" }, workerProvider: provider, defaultDepth: 0,
        defaultRoles: ["researcher", "critic"],
        emergenceProvider: createMockEmergenceProvider(),
        decompositionProvider: createMockDecompositionProvider([
          { id: "subtask-1", objective: "audit the module", role: "researcher", dependsOn: [], successCriterion: "module audited" },
          { id: "subtask-2", objective: "review the interface", role: "critic", dependsOn: [], successCriterion: "interface reviewed" }
        ]),
        askMember: { delegate: true }, maxPeerRounds: 1,
        workerExecutor: createManagedSocietyWorker(nestedRuntime, async (lane) => {
          const { subtaskId, context: member } = lane;
          if (subtaskId === "subtask-1") {
            const peer = member.askMemberPeers![0]!.id;
            replies.push((await member.askMember!(peer, "What did you find?")).reply);
            replies.push((await member.delegateToMember!(peer, "Check the interface.")).reply);
          }
          return nestedSocietyLane(lane);
        })
      })],
      resolveModelProvider: (selection) => selection.ref.modelId === "subagent-fast" ? fast.provider : undefined
    }).executeTask(await context({ subagentModelPolicy: { mode: "fixed" }, subagentModelId: FAST }));

    expect(outcome.kind).toBe("completed");
    expect(replies).toEqual(["member finding from fast-adapter", "member finding from fast-adapter"]);
    expect(fast.memberRequests().some((request) => request.agent.instructions.includes("Respond to peer negotiation"))).toBe(true);
    expect(primary.memberAgentIds()).toEqual([]);
  });

  it.each([
    { askMember: true, maxPeerRounds: 0 },
    { askMember: false, maxPeerRounds: 1 }
  ])("refuses an unbound reply provider with %o", async (replyOptions) => {
    const society = societyFakes();
    const primary = society.fake("agent-adapter", { route: PRIMARY });
    const unbound = society.fake("backup-adapter", { route: BACKUP });
    const fast = society.fake("fast-adapter", { route: SUBAGENT });
    const outcome = await createAgentLoopExecutor({
      provider: primary.provider,
      buildTools: (_provider, _spec, _context, nestedRuntime) => [nestedSocietyTool(unbound.provider, nestedRuntime, replyOptions)],
      resolveModelProvider: (selection) => selection.ref.modelId === "subagent-fast" ? fast.provider : undefined
    }).executeTask(await context({ subagentModelPolicy: { mode: "fixed" }, subagentModelId: FAST }));
    expect(outcome.kind).toBe("denied");
    expect(primary.memberRequests()).toEqual([]);
    expect(unbound.memberRequests()).toEqual([]);
    expect(fast.memberRequests()).toEqual([]);
  });
});

function nestedSocietyLane(input: { assignee: string; subtaskId: string; objective: string }): ManagedNestedAgentRunInput {
  return {
    agentId: `${input.assignee}-${input.subtaskId}`, name: input.assignee, instructions: input.objective, input: input.objective,
    toolNames: [], sessionId: `society:${input.subtaskId}:${input.assignee}`
  };
}

/** A society tool whose members run through the task's nested runtime (workerExecutor), as the managed wiring builds it. */
function nestedSocietyTool(
  workerProvider: ModelProvider,
  nestedRuntime: ManagedNestedAgentRuntime,
  replyOptions: { readonly askMember?: boolean; readonly maxPeerRounds?: number } = {}
): ToolDefinition {
  return createDelegateSocietyTool({
    approval: { mode: "never" },
    workerProvider,
    workerExecutor: createManagedSocietyWorker(nestedRuntime, nestedSocietyLane),
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider([
      { id: "subtask-1", objective: "audit the module", role: "researcher", dependsOn: [], successCriterion: "module audited" }
    ]),
    maxPeerRounds: 0,
    defaultDepth: 0,
    ...replyOptions
  });
}

/**
 * Fakes for a root that calls delegate_to_society once, then answers. The first request any of them sees is
 * the root's, so every request from another agent is a society member's.
 */
function societyFakes() {
  let rootAgentId: string | undefined;
  let rootTurns = 0;
  return {
    fake(id: string, options: { readonly route: { readonly providerId: string; readonly modelId: string }; readonly outage?: Outage }) {
      const requests: ModelRequest[] = [];
      let served = 0;
      const isMember = (request: ModelRequest) => request.agent.id !== rootAgentId;
      const provider: ModelProvider = {
        id,
        supports: ["text"],
        route: { ...options.route, endpointId: "default" },
        async generate(request): Promise<ModelResponse> {
          rootAgentId ??= request.agent.id;
          requests.push(request);
          const member = isMember(request);
          if (options.outage === "all" || (options.outage === "members" && member)) throw outageError(id);
          if (member) {
            served += 1;
            return { content: `member finding from ${id}`, usage: USAGE };
          }
          rootTurns += 1;
          if (rootTurns === 1) {
            return { content: "", toolCalls: [{ id: "call-society", name: "delegate_to_society", arguments: { task: "Audit the module." } }], usage: USAGE };
          }
          return { content: "The task is complete.", usage: USAGE };
        }
      };
      return {
        provider,
        memberRequests: () => requests.filter(isMember),
        memberAgentIds: () => requests.filter(isMember).map((request) => request.agent.id),
        memberServed: () => served
      };
    }
  };
}

/** A society tool whose members run on `workerProvider` (no workerExecutor), as a host composition may build it. */
function societyTool(workerProvider: ModelProvider): ToolDefinition {
  return createDelegateSocietyTool({
    approval: { mode: "never" },
    workerProvider,
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider([
      { id: "subtask-1", objective: "audit the module", role: "researcher", dependsOn: [], successCriterion: "module audited" }
    ]),
    maxPeerRounds: 0,
    defaultDepth: 0
  });
}

describe("managed executor: inherit with host fallback providers", () => {
  it("inherit: a member fails over to a fallback provider when the primary fails hard", async () => {
    const primary = fakeProvider("agent-adapter", { route: PRIMARY, outage: "members" });
    const backup = fakeProvider("backup-adapter", { route: BACKUP });
    const outcome = await executor(primary, [backup]).executeTask(
      await context({ subagentModelPolicy: { mode: "inherit" } })
    );
    expect(outcome.kind).toBe("completed");
    expect(primary.memberServed()).toBe(0);
    expect(primary.memberRequests()).toBeGreaterThan(0);
    expect(backup.memberServed()).toBe(1);
    expect(primary.rootRequests() + backup.rootRequests()).toBeGreaterThanOrEqual(2);
    expect(result(outcome).subagentModel?.policy ?? "inherit").toBe("inherit");
  });

  it("inherit: each member call records its serving provider when a fallback shares the model id", async () => {
    const primary = fakeProvider("agent-adapter", {
      route: PRIMARY,
      memberResponse: (request) => {
        if (request.messages.some((message) => message.role === "tool")) throw outageError("agent-adapter");
        return callModelTool(request);
      }
    });
    const sameModelRoute = { ...BACKUP, modelId: PRIMARY.modelId };
    const backup = fakeProvider("backup-adapter", { route: sameModelRoute });
    const calls: string[] = [];
    const events: TraceEvent[] = [];
    const outcome = await executor(primary, [backup], {
      buildTools: (provider, _spec, _context, nestedRuntime) => [
        delegateTool(nestedRuntime, [MODEL_TOOL]), memberModelTool(provider, calls)
      ],
      trace: { record: (event) => { events.push(event); } }
    }).executeTask(await context({ subagentModelPolicy: { mode: "inherit" } }));

    expect(outcome.kind).toBe("completed");
    expect(calls).toEqual([expect.stringContaining(MEMBER)]);
    expect(primary.memberServed()).toBe(2);
    expect(backup.memberServed()).toBe(1);
    const [nestedAgentId] = calls;
    // One model.subagent.served event per successful member-scope call, including calls from host tools:
    // the member id and physical route's providerId/modelId. Root turns and failed attempts do not emit it.
    expect(traceData(events, "model.subagent.served")).toMatchObject([
      { nestedAgentId, ...PRIMARY },
      { nestedAgentId, ...PRIMARY },
      { nestedAgentId, ...sameModelRoute }
    ]);
  });

  it("explicit inherit traces a member failover even if the primary declares no route", async () => {
    const primary = fakeProvider("agent-adapter", { outage: "members" });
    const backup = fakeProvider("backup-adapter", { route: BACKUP });
    const events: TraceEvent[] = [];
    const ctx = await context({ subagentModelPolicy: { mode: "inherit" } });
    const outcome = await executor(primary, [backup], {
      trace: { record: (event) => { events.push(event); } }
    }).executeTask(ctx);

    expect(outcome.kind).toBe("completed");
    expect(result(outcome)).not.toHaveProperty("subagentModel");
    const nestedAgentId = expect.stringContaining(MEMBER);
    expect(traceData(events, "model.route.failover")).toMatchObject([{ nestedAgentId }]);
    expect(traceData(events, "model.subagent.served")).toEqual([{ nestedAgentId, ...BACKUP }]);
  });

  it("without the subagent fields: a member failover preserves the route trace data shape", async () => {
    const primary = fakeProvider("agent-adapter", { route: PRIMARY, outage: "members" });
    const backup = fakeProvider("backup-adapter", { route: BACKUP });
    const events: TraceEvent[] = [];
    const ctx = await context();
    const outcome = await executor(primary, [backup], {
      trace: { record: (event) => { events.push(event); } }
    }).executeTask(ctx);
    expect(outcome.kind).toBe("completed");
    expect(primary.memberServed()).toBe(0);
    expect(backup.memberServed()).toBe(1);
    expect(result(outcome)).not.toHaveProperty("subagentModel");
    expect(traceData(events, "model.route.failover")).toEqual([{
      protocol: OMEGA_ROUTE_FAILOVER_PROTOCOL,
      agentId: ctx.spec.id,
      fromProviderId: primary.provider.id,
      toProviderId: backup.provider.id,
      reason: outageError(primary.provider.id).message,
      fromBreakerState: "closed",
      attempt: 1,
      exhausted: false
    }]);
  });
});

describe("managed executor: inherit and no-field runs keep their society members and response model", () => {
  it.each([
    ["inherit", { subagentModelPolicy: { mode: "inherit" } }],
    ["without the subagent fields", {}]
  ] as const)("%s: a delegate_to_society tool on the provider handed to buildTools dispatches its member", async (_name, fields) => {
    const society = societyFakes();
    const root = society.fake("root-adapter", { route: PRIMARY });
    const outcome = await createAgentLoopExecutor({
      provider: root.provider,
      buildTools: (provider) => [societyTool(provider)],
      resolveModelProvider: () => { throw new Error("unexpected resolution"); }
    }).executeTask(await context(fields));
    expect(outcome.kind).toBe("completed");
    expect(root.memberServed(), "no society member ran").toBeGreaterThan(0);
  });

  it("inherit: a delegate_to_society tool through the nested runtime dispatches its member", async () => {
    const society = societyFakes();
    const root = society.fake("root-adapter", { route: PRIMARY });
    const outcome = await createAgentLoopExecutor({
      provider: root.provider,
      buildTools: (provider, _spec, _context, nestedRuntime) => [nestedSocietyTool(provider, nestedRuntime)],
      resolveModelProvider: () => { throw new Error("unexpected resolution"); }
    }).executeTask(await context({ subagentModelPolicy: { mode: "inherit" } }));
    expect(outcome.kind).toBe("completed");
    expect(root.memberServed(), "no society member ran").toBeGreaterThan(0);
  });

  it("without the subagent fields: the result names the model a response class reports through an accessor", async () => {
    class ResponseMetadata { get model() { return "served-model"; } }
    const root = fakeProvider("agent-adapter", { route: PRIMARY });
    const provider: ModelProvider = {
      ...root.provider,
      async generate() { return { content: "The task is complete.", raw: new ResponseMetadata(), usage: USAGE }; }
    };
    const outcome = await createAgentLoopExecutor({
      provider,
      buildTools: () => [],
      resolveModelProvider: () => { throw new Error("unexpected resolution"); }
    }).executeTask(await context());
    expect(outcome.kind).toBe("completed");
    expect(result(outcome).model?.modelId).toBe("served-model");
  });
});

describe("(1) host provider composites and pinned members", () => {
  it.each([
    ["fixed with an id", { subagentModelPolicy: { mode: "fixed" }, subagentModelId: FAST }, false],
    ["allowed-list with an id", { subagentModelPolicy: { mode: "allowed-list", modelIds: [FAST] }, subagentModelId: FAST }, false],
    ["allowed-list without an id", { subagentModelPolicy: { mode: "allowed-list", modelIds: [ref(PRIMARY)] } }, true]
  ] as const)("(1) %s: a host failover composite cannot serve an off-list model", async (_shape, fields, reusePrimary) => {
    const primary = fakeProvider("agent-adapter", { route: PRIMARY, outage: reusePrimary ? "members" : "none" });
    const fast = fakeProvider("fast-adapter", { route: FAST_ROUTE, outage: "members" });
    const backup = fakeProvider("backup-adapter", { route: BACKUP });
    const selected = reusePrimary ? primary : fast;
    const composite = createProviderFailover({ providers: [selected.provider, backup.provider], isHardFailure: () => true });
    const events: TraceEvent[] = [];
    const outcome = await executor(primary, [], {
      ...(reusePrimary ? { provider: { ...composite, route: primary.provider.route! } } : {}),
      resolveModelProvider: () => composite,
      trace: { record: (event) => { events.push(event); } }
    }).executeTask(await context(fields));

    expect(backup.memberServed(), `host composite let off-list ${ref(BACKUP)} answer a pinned member (reported: ${JSON.stringify(result(outcome).subagentModel)})`).toBe(0);
    expect(backup.memberRequests(), `host composite sent a pinned member request to off-list ${ref(BACKUP)}`).toBe(0);
    expect(result(outcome)).not.toHaveProperty("subagentModel");
    expect(traceData(events, "model.subagent.served")).toEqual([]);
    if (outcome.kind === "denied") {
      expect(outcome.result.failureCode).toBe("subagent_model_not_allowed");
      expect(outcome.reason).toMatch(/failover|composite|multiple.*routes/iu);
    } else {
      // Unwrapping is also valid; the admitted leaf is down, so no model answered the member.
      expect(selected.memberRequests()).toBeGreaterThan(0);
      expect(selected.memberServed()).toBe(0);
    }
  });

  it.each(["fixed", "allowed-list"] as const)("(1) guard: %s reports the admitted adapter that actually answered", async (policy) => {
    const primary = fakeProvider("agent-adapter", { route: PRIMARY });
    const fast = fakeProvider("fast-adapter", { route: FAST_ROUTE });
    const events: TraceEvent[] = [];
    const outcome = await executor(primary, [], {
      resolveModelProvider: () => fast.provider,
      trace: { record: (event) => { events.push(event); } }
    }).executeTask(await context({
      subagentModelPolicy: policy === "fixed" ? { mode: policy } : { mode: policy, modelIds: [FAST] },
      subagentModelId: FAST
    }));
    expect(outcome.kind).toBe("completed");
    expect(primary.memberRequests()).toBe(0);
    expect(fast.memberServed()).toBe(1);
    expect(result(outcome).subagentModel).toEqual({ ...FAST_ROUTE, policy });
    expect(traceData(events, "model.subagent.served")).toEqual([{ nestedAgentId: expect.stringContaining(MEMBER), ...FAST_ROUTE }]);
  });

  it.each([false, true])("(1) denies a composite beneath an opaque override (retry and cache: %s)", async (wrapped) => {
    const primary = fakeProvider("agent-adapter", { route: PRIMARY });
    const fast = fakeProvider("fast-adapter", { route: FAST_ROUTE, outage: "members" });
    const backup = fakeProvider("backup-adapter", { route: BACKUP });
    const composite = createProviderFailover({ providers: [fast.provider, backup.provider], isHardFailure: () => true });
    const opaque = Object.create(composite, {
      generate: { value: (request: ModelRequest) => composite.generate(request) }
    }) as ModelProvider;
    const provider = wrapped ? withModelResponseCache(createRetryingModelProvider(opaque), new InMemoryModelResponseCache()) : opaque;
    const outcome = await executor(primary, [], { resolveModelProvider: () => provider }).executeTask(
      await context({ subagentModelPolicy: { mode: "fixed" }, subagentModelId: FAST })
    );
    expect(outcome.kind).toBe("denied");
    expect(result(outcome).failureCode).toBe("subagent_model_not_allowed");
    expect(result(outcome)).not.toHaveProperty("subagentModel");
    expect(fast.requests.length + backup.requests.length).toBe(0);
  });

  it("(1) preserves a single route through cache and retry and reports its response model", async () => {
    const primary = fakeProvider("agent-adapter", { route: PRIMARY });
    let attempts = 0;
    const servedModel = "subagent-fast-2026-07-23";
    const fast = fakeProvider("fast-adapter", {
      memberResponse: () => {
        if (++attempts === 1) throw Object.assign(outageError("fast-adapter"), { replaySafe: true });
        return { content: "A member answer.", usage: USAGE, raw: { model: servedModel } };
      }
    });
    const provider = withModelResponseCache(
      createRetryingModelProvider({ ...fast.provider, requestModel: FAST_ROUTE.modelId }), new InMemoryModelResponseCache()
    );
    const events: TraceEvent[] = [];
    const outcome = await executor(primary, [], {
      resolveModelProvider: () => provider,
      trace: { record: (event) => { events.push(event); } }
    }).executeTask(await context({ subagentModelId: FAST }));
    const served = { providerId: FAST_ROUTE.providerId, modelId: servedModel };
    expect(outcome.kind).toBe("completed");
    expect(fast.memberRequests()).toBe(2);
    expect(fast.memberServed()).toBe(1);
    // A dated alias of the pin is delivered; the receipt and trace carry the value-free mismatch flag.
    expect(result(outcome).subagentModel).toEqual({ ...served, policy: "fixed", servedModelMismatch: true });
    expect(traceData(events, "model.subagent.served")).toEqual([{ nestedAgentId: expect.stringContaining(MEMBER), ...served, servedModelMismatch: true }]);
  });

  it("(1) refuses a single physical adapter that declares a different route", async () => {
    const primary = fakeProvider("agent-adapter", { route: PRIMARY });
    const backup = fakeProvider("backup-adapter", { route: BACKUP });
    const outcome = await executor(primary, [], { resolveModelProvider: () => backup.provider }).executeTask(
      await context({ subagentModelPolicy: { mode: "allowed-list", modelIds: [FAST] }, subagentModelId: FAST })
    );
    expect(outcome.kind).toBe("denied");
    expect(result(outcome).failureCode).toBe("subagent_model_not_allowed");
    expect(backup.requests).toHaveLength(0);
  });

  it.each([
    ["inherit", { subagentModelPolicy: { mode: "inherit" } }],
    ["no policy", {}]
  ] as const)("(1) guard: %s keeps a composite supplied by the per-run task-model override", async (_shape, fields) => {
    const primary = fakeProvider("agent-adapter", { route: PRIMARY });
    const overridden = fakeProvider("fast-adapter", { route: FAST_ROUTE, outage: "members" });
    const backup = fakeProvider("backup-adapter", { route: BACKUP });
    const composite = createProviderFailover({ providers: [overridden.provider, backup.provider], isHardFailure: () => true });
    const resolve = vi.fn(() => composite);
    const outcome = await executor(primary, [], { resolveModelProvider: resolve }).executeTask(await context({
      ...fields, model: { execution: { ref: FAST_ROUTE } }
    }));

    expect(outcome.kind).toBe("completed");
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(primary.requests).toHaveLength(0);
    expect(overridden.rootRequests()).toBe(2);
    expect(overridden.memberServed()).toBe(0);
    expect(backup.memberServed()).toBe(1);
    expect(result(outcome).model).toEqual({ ...FAST_ROUTE, layer: "call" });
    if (!("subagentModelPolicy" in fields)) expect(result(outcome)).not.toHaveProperty("subagentModel");
  });
});

const SOCIETY_MEMBER_MARKER = "Round-four society member marker";
const isSocietyMemberRequest = (request: ModelRequest) => request.messages.some(
  (message) => message.role === "user" && typeof message.content === "string" && message.content.includes(SOCIETY_MEMBER_MARKER)
);
const scriptedSociety = () => ({
  emergenceProvider: createMockEmergenceProvider(),
  decompositionProvider: createMockDecompositionProvider([
    { id: "subtask-1", objective: `${SOCIETY_MEMBER_MARKER}: audit the fixture module.`, role: "explore", dependsOn: [], successCriterion: "module audited" },
    { id: "subtask-2", objective: `${SOCIETY_MEMBER_MARKER}: review the fixture interface.`, role: "review", dependsOn: [], successCriterion: "interface reviewed" }
  ]),
  maxPeerRounds: 0
});
const ONLY_FAST = { subagentModelPolicy: { mode: "allowed-list", modelIds: [FAST] }, subagentModelId: FAST };
const callSocietyTool = (turn: number): ModelResponse | undefined => turn === 1
  ? { content: "", toolCalls: [{ id: "call-society", name: "delegate_to_society", arguments: { task: "Audit the module." } }], usage: USAGE }
  : undefined;

function facadeSocietyTool(provider: ModelProvider): ToolDefinition {
  return createDelegateSocietyTool({
    ...scriptedSociety(),
    approval: { mode: "never" },
    workerProvider: provider,
    defaultRoles: ["explore", "review"],
    defaultDepth: 0,
    workerExecutor: async ({ objective }) => {
      const response = await provider.generate({
        agent: { id: MEMBER, name: "Member one", instructions: "Audit the fixture module.", model: provider.id },
        messages: [{ role: "user", content: objective }], tools: [], modalities: ["text"]
      });
      return typeof response.content === "string" ? response.content : JSON.stringify(response.content);
    }
  });
}

function directSocietyTool(workerProvider: ModelProvider): ToolDefinition {
  return {
    name: "fixture_delegate",
    description: "Audit the module with a society.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: async () => {
      const society = await runSociety("Audit the module.", [
        { id: `${MEMBER}-explore`, name: "Explorer", capabilities: "research audit module" },
        { id: `${MEMBER}-review`, name: "Reviewer", capabilities: "review fixture interface" }
      ], { quorum: 1 }, {
        ...scriptedSociety(),
        roles: [
          { name: "explore", description: "research audit module", required: true },
          { name: "review", description: "review fixture interface", required: true }
        ],
        workerProvider
      });
      return { member: society.mergedArtifact };
    }
  };
}

function expectSocietyPinnedOrRefused(outcome: ExecutorOutcome, primary: Fake, fast: Fake): void {
  const taskResult = result(outcome);
  const toolMessages = primary.requests.flatMap((request) => request.messages.filter(({ role }) => role === "tool"));
  if (fast.requests.some(isSocietyMemberRequest)) {
    expect(outcome.kind).toBe("completed");
    expect(fast.memberServed()).toBeGreaterThan(0);
    expect(JSON.stringify(toolMessages)).toContain("member finding from fast-adapter");
  } else {
    if (outcome.kind === "denied") expect(taskResult.failureCode).toBe("subagent_model_not_allowed");
    // A stock delegate can be refused before the root call, but an unannotated tool can be refused
    // only during execution. Its explicit refusal must survive as a tool error or task failure.
    expect(`${taskResult.failureReason ?? ""} ${JSON.stringify(toolMessages)}`)
      .toMatch(/subagent.model|managed (?:member|nested runtime)|outside the task.s allowed.list/iu);
    expect(JSON.stringify(toolMessages)).not.toContain("member finding from");
  }
}

describe("(2) managed society member dispatch through host tools", () => {
  it("(2) a host workerExecutor using the buildTools facade cannot get an off-list fallback answer", async () => {
    const primary = fakeProvider("agent-adapter", {
      route: PRIMARY,
      rootResponse: callSocietyTool,
      memberResponse: (request) => {
        if (isSocietyMemberRequest(request)) throw outageError("agent-adapter");
        return undefined;
      }
    });
    const backup = fakeProvider("backup-adapter", { route: BACKUP });
    const fast = fakeProvider("fast-adapter", { route: FAST_ROUTE });
    const outcome = await executor(primary, [backup], {
      buildTools: (provider) => [facadeSocietyTool(provider)],
      resolveModelProvider: () => fast.provider
    }).executeTask(await context(ONLY_FAST));

    expect(backup.answeredMemberRequests.filter(isSocietyMemberRequest), `P1: host workerExecutor got a member answer from off-list ${ref(BACKUP)}`).toHaveLength(0);
    expect(backup.requests.filter(isSocietyMemberRequest), `host workerExecutor sent a member prompt to off-list ${ref(BACKUP)}`).toHaveLength(0);
    expect(primary.requests.filter(isSocietyMemberRequest), `host workerExecutor sent a member prompt via the root route ${ref(PRIMARY)}`).toHaveLength(0);
    expectSocietyPinnedOrRefused(outcome, primary, fast);
  });

  it("(2) an unannotated tool calling runSociety directly cannot serve a member from its own off-list adapter", async () => {
    const primary = fakeProvider("agent-adapter", { route: PRIMARY });
    const offList = fakeProvider("direct-society-backup", { route: BACKUP });
    const fast = fakeProvider("fast-adapter", { route: FAST_ROUTE });
    const outcome = await executor(primary, [], {
      buildTools: () => [directSocietyTool(offList.provider)],
      resolveModelProvider: () => fast.provider
    }).executeTask(await context(ONLY_FAST));

    expect(offList.answeredMemberRequests.filter(isSocietyMemberRequest), `P1: direct runSociety got a member answer from off-list ${ref(BACKUP)}`).toHaveLength(0);
    expect(offList.requests.filter(isSocietyMemberRequest), `direct runSociety sent a member prompt to off-list ${ref(BACKUP)}`).toHaveLength(0);
    expect(primary.requests.filter(isSocietyMemberRequest)).toHaveLength(0);
    expectSocietyPinnedOrRefused(outcome, primary, fast);
  });

  it("(2) routes direct provider-based society members through the bound facade", async () => {
    const primary = fakeProvider("agent-adapter", { route: PRIMARY });
    const fast = fakeProvider("fast-adapter", { route: FAST_ROUTE });
    const outcome = await executor(primary, [], {
      buildTools: (provider) => [directSocietyTool(provider)],
      resolveModelProvider: () => fast.provider
    }).executeTask(await context(ONLY_FAST));

    expect(outcome.kind).toBe("completed");
    expect(primary.requests.filter(isSocietyMemberRequest)).toHaveLength(0);
    expect(fast.answeredMemberRequests.filter(isSocietyMemberRequest)).toHaveLength(2);
    expect(result(outcome).subagentModel).toEqual({ ...FAST_ROUTE, policy: "allowed-list" });
  });

  it("(2) refuses an opaque tree worker after replaying its tool approval", async () => {
    const primary = fakeProvider("agent-adapter", { route: PRIMARY });
    const fast = fakeProvider("fast-adapter", { route: FAST_ROUTE });
    const backup = fakeProvider("backup-adapter", { route: BACKUP });
    const workerExecutor = vi.fn(async () => {
      const response = await backup.provider.generate({
        agent: { id: MEMBER, name: "Member", instructions: SOCIETY_MEMBER_MARKER, model: backup.provider.id },
        messages: [{ role: "user", content: SOCIETY_MEMBER_MARKER }], tools: [], modalities: ["text"]
      });
      return String(response.content);
    });
    const base = await context(ONLY_FAST);
    const spec = createManagedAgentSpec({
      id: base.spec.id, name: base.spec.name, purpose: "Hermetic fixture.", accountId: base.spec.accountId,
      memoryScope: base.spec.memoryScope,
      sandboxPolicy: { kind: "local" }, approvalPolicy: { riskyActions: "require_approval" }
    });
    const ctx = { ...base, spec, hostStateDir: path.join(base.workspace.rootDir, "host-state") };
    const newExecutor = () => executor(primary, [], {
      buildTools: (workerProvider) => [{
        name: "fixture_delegate", description: "Audit with a society tree.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        annotations: { risk: "high", approval: { mode: "always", reason: "fixture review" } },
        execute: async () => {
          const tree = await runSocietyTree({
            goal: "Audit the module.", successCriteria: ["Module audited"],
            budget: { steps: 2, depthRemaining: 0 }, authorityScope: ["execute", "decompose", "delegate"]
          }, [
            { id: `${MEMBER}-explore`, name: "Explorer", capabilities: "research audit module" }
          ], {}, { runtimeOptions: { ...scriptedSociety(), workerProvider, workerExecutor } });
          return { member: tree.rootResult.mergedArtifact };
        }
      }],
      resolveModelProvider: () => fast.provider
    });
    const waiting = await newExecutor().executeTask({
      ...ctx,
      requestApproval: async () => ({ status: "suspend", request: {
        id: "approval-tree", taskId: ctx.task.id, agentId: ctx.task.agentId, stepIndex: 0,
        command: ["fixture_delegate"], reason: "fixture review", requestedAt: "2026-08-13T00:00:00.000Z", approvers: []
      } })
    });
    expect(waiting.kind).toBe("awaiting_approval");

    const outcome = await newExecutor().executeTask(ctx);
    expect(outcome.kind).toBe("completed");
    expect(workerExecutor).not.toHaveBeenCalled();
    expect(backup.requests).toHaveLength(0);
    expect(primary.rootRequests()).toBe(2);
    expectSocietyPinnedOrRefused(outcome, primary, fast);
  });

  it.each([
    ["inherit", { subagentModelPolicy: { mode: "inherit" } }],
    ["no policy", {}]
  ] as const)("(2) guard: %s keeps host workerExecutor calls on the shared facade available", async (_shape, fields) => {
    const primary = fakeProvider("agent-adapter", { route: PRIMARY, rootResponse: callSocietyTool });
    const outcome = await executor(primary, [], {
      buildTools: (provider) => [facadeSocietyTool(provider)]
    }).executeTask(await context(fields));
    expect(outcome.kind).toBe("completed");
    expect(primary.requests.filter(isSocietyMemberRequest)).toHaveLength(2);
    expect(primary.memberServed()).toBe(2);
  });

  it.each([
    ["inherit", { subagentModelPolicy: { mode: "inherit" } }, undefined],
    ["no policy", {}, undefined],
    ["inherit with a per-run model override", { subagentModelPolicy: { mode: "inherit" } }, FAST_ROUTE],
    ["no policy with a per-run model override", {}, FAST_ROUTE]
  ] as const)("(2) guard: %s keeps direct society execution available", async (_shape, fields, override) => {
    const primary = fakeProvider("agent-adapter", { route: PRIMARY });
    const fast = fakeProvider("fast-adapter", { route: FAST_ROUTE });
    const worker = fakeProvider("society-worker", { route: BACKUP });
    const resolve = vi.fn(() => fast.provider);
    const outcome = await executor(primary, [], {
      buildTools: () => [directSocietyTool(worker.provider)],
      resolveModelProvider: resolve
    }).executeTask(await context({ ...fields, ...(override ? { model: { execution: { ref: override } } } : {}) }));
    expect(outcome.kind).toBe("completed");
    expect(worker.requests.filter(isSocietyMemberRequest)).not.toHaveLength(0);
    expect(worker.memberServed()).toBeGreaterThan(0);
    expect(resolve).toHaveBeenCalledTimes(override ? 1 : 0);
    if (override) {
      expect(primary.requests).toHaveLength(0);
      expect(fast.rootRequests()).toBe(2);
      expect(result(outcome).model).toEqual({ ...override, layer: "call" });
    }
    if (!("subagentModelPolicy" in fields)) expect(result(outcome)).not.toHaveProperty("subagentModel");
  });
});

describe("(6) member-scope streaming through a generate-only cache layer", () => {
  it("(6) the buildTools facade streams two identical requests through the pinned adapter's cache", async () => {
    const primary = fakeProvider("agent-adapter", { route: PRIMARY, outage: "members" });
    primary.provider.stream = async function* (request) {
      yield { kind: "model.stream.completed", response: await primary.provider.generate(request) };
    };
    const backup = fakeProvider("backup-adapter", { route: BACKUP });
    const fast = fakeProvider("fast-adapter", { route: FAST_ROUTE, memberResponse: callModelTool });
    const nativeStream = vi.fn(async function* (request: ModelRequest) {
      yield { kind: "model.stream.completed" as const, response: await fast.provider.generate(request) };
    });
    fast.provider.stream = nativeStream;
    const cached = withModelResponseCache(fast.provider, new InMemoryModelResponseCache(), { shouldCache: isModelToolRequest });
    const calls: string[] = [];
    const streamed: ModelResponse[] = [];
    const outcome = await executor(primary, [backup], {
      buildTools: (provider, _spec, _context, nestedRuntime) => [
        delegateTool(nestedRuntime, [MODEL_TOOL]), memberModelTool(provider, calls, streamed, 2)
      ],
      resolveModelProvider: () => cached
    }).executeTask(await context({ subagentModelPolicy: { mode: "fixed" }, subagentModelId: FAST }));

    expect(outcome.kind).toBe("completed");
    expect(calls).toEqual([expect.stringContaining(MEMBER)]);
    expect(streamed.map((response) => response.content)).toEqual(Array(2).fill("member finding from fast-adapter"));
    expect([...primary.requests, ...backup.requests].filter(isModelToolRequest)).toHaveLength(0);
    expect(nativeStream.mock.calls.filter(([request]) => isModelToolRequest(request)), "member facade native stream bypassed the pinned response cache").toHaveLength(0);
    expect(fast.requests.filter(isModelToolRequest), "two identical streams should require only one physical helper request").toHaveLength(1);
  });
});

describe("(7) inherited subagent model on approval replay", () => {
  it("(7) an approval resume still reports the fallback that answered the member before suspension", async () => {
    const primary = fakeProvider("agent-adapter", {
      route: PRIMARY,
      outage: "members",
      rootResponse: (turn) => turn === 2
        ? { content: "Requesting fixture review.", toolCalls: [{ id: "call-reviewed", name: "reviewed_action", arguments: {} }], usage: USAGE }
        : undefined
    });
    const backup = fakeProvider("backup-adapter", { route: BACKUP });
    const executeReviewed = vi.fn(async () => ({ ok: true }));
    const reviewed: ToolDefinition = {
      name: "reviewed_action", description: "A fixture action requiring review.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnly: false, risk: "high", approval: { mode: "always", reason: "fixture review" } },
      execute: executeReviewed
    };
    const base = await context({ subagentModelPolicy: { mode: "inherit" } });
    const spec = createManagedAgentSpec({
      id: base.spec.id, name: base.spec.name, purpose: "Hermetic fixture.", accountId: base.spec.accountId,
      memoryScope: base.spec.memoryScope,
      sandboxPolicy: { kind: "local" }, approvalPolicy: { riskyActions: "require_approval" }
    });
    const ctx: ManagedTaskExecutionContext = { ...base, spec, hostStateDir: path.join(base.workspace.rootDir, "host-state") };
    const events: TraceEvent[] = [];
    const newExecutor = () => executor(primary, [backup], {
      buildTools: (_provider, _spec, _context, nestedRuntime) => [delegateTool(nestedRuntime), reviewed],
      trace: { record: (event) => { events.push(event); } }
    });
    const waiting = await newExecutor().executeTask({
      ...ctx,
      requestApproval: async () => ({ status: "suspend", request: {
        id: "approval-reviewed", taskId: ctx.task.id, agentId: ctx.task.agentId, stepIndex: 0,
        command: [reviewed.name], reason: "fixture review", requestedAt: "2026-08-13T00:00:00.000Z", approvers: []
      } })
    });
    expect(waiting.kind).toBe("awaiting_approval");
    expect(executeReviewed).not.toHaveBeenCalled();
    expect(backup.memberServed()).toBe(1);
    expect(primary.memberServed()).toBe(0);
    const memberAttempts = [primary.memberRequests(), backup.memberRequests()];

    const completed = await newExecutor().executeTask(ctx);
    expect(completed.kind).toBe("completed");
    expect(executeReviewed).toHaveBeenCalledTimes(1);
    expect([primary.memberRequests(), backup.memberRequests()]).toEqual(memberAttempts);
    expect(traceData(events, "model.subagent.served")).toEqual([{ nestedAgentId: expect.stringContaining(MEMBER), ...BACKUP }]);
    expect(result(completed).subagentModel, "approval resume forgot the member's serving fallback").toEqual({ ...BACKUP, policy: "inherit" });
  });
});

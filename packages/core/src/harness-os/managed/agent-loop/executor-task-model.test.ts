/** Deterministic per-task selection tests: real managed loop, scripted physical providers. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { MemoryEvent } from "../../../harness-os-memory-event-log.js";
import type { SandboxVerificationExecInput } from "../../../harness-os-sandbox.js";
import { OMEGA_EXECUTED_SPEC_VERIFIER_AGENT_ID } from "../../../spec-grounded-verify.js";
import type { ModelPolicy } from "../../../model-registry/selection.js";
import type { ModelRetryOptions } from "../../../model-retry.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "../../../types.js";
import type { ManagedModelRoutingConfiguration } from "../model-routing.js";
import { createManagedAgentSpec } from "../spec.js";
import {
  OMEGA_AGENT_TASK_PROTOCOL,
  OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
  type ExecutorOutcome,
  type ManagedTaskExecutionContext,
  type ManagedTaskRecord
} from "../types.js";
import { createAgentLoopExecutor, type AgentLoopExecutorOptions } from "./executor.js";

// Exercise the real retry/failover stack without wall-clock backoff.
vi.mock("../../../model-retry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../model-retry.js")>();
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
const CALL_MODEL: ModelPolicy = {
  execution: { ref: { providerId: "call-vendor", modelId: "call-model" } }
};
const EXPECTED_CALL = { providerId: "call-vendor", modelId: "call-model", layer: "call" };

function fakeProvider(id: string, response?: ModelResponse | Error) {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id,
    supports: ["text"],
    honorsMaxOutputTokens: true,
    billing: "paid",
    hardBudget: { estimateInputTokens: () => 100 },
    async generate(request) {
      requests.push(request);
      if (response instanceof Error) throw response;
      return response ?? { content: "The task is complete.", usage: { inputTokens: 40, outputTokens: 10, totalTokens: 50 } };
    }
  };
  return { provider, requests };
}

function route(providerId: string, model: string): ManagedModelRoutingConfiguration {
  return { backend: "test", provider: "scripted", model, providerId, priceTable: { [providerId]: PRICE } };
}

async function context(model?: ModelPolicy, strict = false): Promise<ManagedTaskExecutionContext> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "omega-executor-task-model-"));
  scratch.push(rootDir);
  const task = {
    protocol: OMEGA_AGENT_TASK_PROTOCOL, id: "task-model", agentId: "model-agent", ownerAccountId: "account-model",
    title: "Model choice", status: "running",
    input: { kind: "agent-goal", goal: "Answer briefly.", ...(model !== undefined ? { model } : {}) },
    lineage: { protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL, treeId: "tree", rootTaskId: "task-model", nodeId: "root", kind: "root", depth: 0, childOrdinal: 0, path: ["root"] },
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), stepResults: [], spend: { costUsd: 0, tokens: 0 }
  } as unknown as ManagedTaskRecord;
  const spec = createManagedAgentSpec({
    id: task.agentId, name: "Model choice", purpose: "Hermetic fixture.", accountId: "account-model",
    memoryScope: { protocol: "omega-memory-scope-ref/v0", id: "scope", scope: "process", agentId: task.agentId },
    sandboxPolicy: { kind: "local" }, approvalPolicy: { riskyActions: "deny" },
    ...(strict ? {
      metadata: { modelRoute: "agent-model" },
      budget: { perTask: { maxTokens: 100_000, maxCostUsd: 1, maxWallMs: 60_000 } }
    } : {})
  });
  let memoryId = 0;
  return {
    task, spec, deployment: { processId: "process-model", version: spec.version },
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

function expectDenied(outcome: ExecutorOutcome, code: string) {
  expect(outcome.kind).toBe("denied");
  expect(result(outcome)).toMatchObject({ status: "denied", failureCode: code, spend: { costUsd: 0, tokens: 0 } });
  if (outcome.kind === "denied") expect(outcome.reason).toBe(outcome.result.failureReason);
  expect(result(outcome).model).toBeUndefined();
}

describe("managed executor: per-task model choice", () => {
  it("runs a task on its call-layer model and records it", async () => {
    const primary = fakeProvider("agent-adapter");
    const override = fakeProvider("call-adapter");
    const ctx = await context(CALL_MODEL);
    let resolutions = 0;
    const outcome = await createAgentLoopExecutor({
      provider: primary.provider, buildTools: () => [],
      resolveModelProvider: (selection, executionContext) => {
        resolutions += 1;
        expect(selection).toEqual(CALL_MODEL.execution);
        expect(executionContext).toBe(ctx);
        return override.provider;
      }
    }).executeTask(ctx);
    expect(outcome.kind).toBe("completed");
    expect(resolutions).toBe(1);
    expect(primary.requests).toHaveLength(0);
    expect(override.requests).toHaveLength(1);
    expect(result(outcome).model).toEqual(EXPECTED_CALL);
  });

  it("without a call-layer model the task runs on the agent's provider", async () => {
    const primary = fakeProvider("agent-adapter");
    const outcome = await createAgentLoopExecutor({
      provider: primary.provider, buildTools: () => [],
      resolveModelProvider: () => { throw new Error("unexpected resolution"); }
    }).executeTask(await context());
    expect(outcome.kind).toBe("completed");
    expect(primary.requests).toHaveLength(1);
    expect(result(outcome).model).toEqual({ providerId: "agent-adapter", modelId: "agent-adapter", layer: "agent" });
  });

  it("records the agent provider's canonical route when known", async () => {
    const primary = fakeProvider("agent-adapter");
    const outcome = await createAgentLoopExecutor({
      provider: { ...primary.provider, route: { providerId: "agent-vendor", endpointId: "default", modelId: "agent-model" } },
      buildTools: () => []
    }).executeTask(await context());
    expect(outcome.kind).toBe("completed");
    expect(result(outcome).model).toEqual({ providerId: "agent-vendor", modelId: "agent-model", layer: "agent" });
  });

  it("refuses a call-layer model the org policy blocks, before any model call", async () => {
    const primary = fakeProvider("agent-adapter");
    const override = fakeProvider("call-adapter");
    let resolutions = 0;
    const outcome = await createAgentLoopExecutor({
      provider: primary.provider, buildTools: () => [],
      orgModelPolicy: { name: "allowed models", deniedModels: ["call-model"] },
      resolveModelProvider: () => { resolutions += 1; return override.provider; }
    }).executeTask(await context(CALL_MODEL));
    expectDenied(outcome, "model_blocked_by_policy");
    expect(result(outcome).failureReason).toBe("allowed models: call-model is on the denied-models list");
    expect(resolutions).toBe(0);
    expect(primary.requests.length + override.requests.length).toBe(0);
  });

  it.each(["absent", "undefined"] as const)("refuses a call-layer model when the host cannot resolve a provider (%s)", async (mode) => {
    const primary = fakeProvider("agent-adapter");
    const outcome = await createAgentLoopExecutor({
      provider: primary.provider, buildTools: () => [],
      ...(mode === "undefined" ? { resolveModelProvider: () => undefined } : {})
    }).executeTask(await context(CALL_MODEL));
    expectDenied(outcome, "model_override_unsupported");
    expect(primary.requests).toHaveLength(0);
  });

  it("on a strictly routed deployment, a resolver route runs the override and its routing receipt names that route", async () => {
    const primary = fakeProvider("agent-adapter");
    const override = fakeProvider("call-adapter");
    const overrideRoute = route(override.provider.id, "call-model");
    const outcome = await createAgentLoopExecutor({
      provider: primary.provider, buildTools: () => [], routing: route(primary.provider.id, "agent-model"),
      modelPriceTable: { "call-adapter": { inputPerMillionUsd: 1000, outputPerMillionUsd: 1000 } },
      resolveModelProvider: () => ({ provider: override.provider, routing: overrideRoute })
    }).executeTask(await context(CALL_MODEL, true));
    expect(outcome.kind).toBe("completed");
    expect(primary.requests).toHaveLength(0);
    expect(override.requests).toHaveLength(1);
    expect(result(outcome).model).toEqual(EXPECTED_CALL);
    expect(result(outcome).modelRoutingReceipt).toMatchObject({
      model: "call-model", providerId: "call-adapter", taskId: "task-model", processId: "process-model",
      priceTable: { rates: [{ providerId: "call-adapter", ...PRICE }] }
    });
    expect(result(outcome).modelRoutingReceipt?.integrity.hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(result(outcome).spend.costUsd).toBeCloseTo((40 + 10 * 4) / 1_000_000, 10);
  });

  it.each(["absent", "undefined", "bare", "object"] as const)("on a strictly routed deployment, an override without a resolver route is refused before any model call (model_override_unrouted, %s)", async (mode) => {
    const primary = fakeProvider("agent-adapter");
    const override = fakeProvider("call-adapter");
    const resolveModelProvider: AgentLoopExecutorOptions["resolveModelProvider"] = () =>
      mode === "undefined" ? undefined : mode === "bare" ? override.provider : { provider: override.provider };
    const outcome = await createAgentLoopExecutor({
      provider: primary.provider, buildTools: () => [], routing: route(primary.provider.id, "agent-model"),
      ...(mode === "absent" ? {} : { resolveModelProvider })
    }).executeTask(await context(CALL_MODEL, true));
    expectDenied(outcome, "model_override_unrouted");
    expect(primary.requests.length + override.requests.length).toBe(0);
  });

  it("a resolver route whose price is unknown is refused by the existing route checks, before any model call", async () => {
    const primary = fakeProvider("agent-adapter");
    const override = fakeProvider("call-adapter");
    const outcome = await createAgentLoopExecutor({
      provider: primary.provider, buildTools: () => [], routing: route(primary.provider.id, "agent-model"),
      modelPriceTable: { "call-adapter": PRICE },
      resolveModelProvider: () => ({ provider: override.provider, routing: { ...route(override.provider.id, "call-model"), priceTable: {} } })
    }).executeTask(await context(CALL_MODEL, true));
    expect(outcome.kind).toBe("failed");
    expect(result(outcome).failureCode).toBe("budget_exceeded");
    expect(result(outcome).failureReason).toMatch(/no positive price-table rate/u);
    expect(result(outcome).modelRoutingReceipt).toBeUndefined();
    expect(primary.requests.length + override.requests.length).toBe(0);
  });

  it("ignores a resolver route when strict routing is not mounted", async () => {
    const primary = fakeProvider("agent-adapter");
    const override = fakeProvider("call-adapter");
    const outcome = await createAgentLoopExecutor({
      provider: primary.provider, buildTools: () => [],
      resolveModelProvider: () => ({ provider: override.provider, routing: { ...route("wrong-adapter", "wrong-model"), priceTable: {} } })
    }).executeTask(await context(CALL_MODEL));
    expect(outcome.kind).toBe("completed");
    expect(primary.requests).toHaveLength(0);
    expect(override.requests).toHaveLength(1);
    expect(result(outcome).model).toEqual(EXPECTED_CALL);
    expect(result(outcome).modelRoutingReceipt).toBeUndefined();
  });

  it("a strictly routed override without per-task hard limits is refused before any model call", async () => {
    const primary = fakeProvider("agent-adapter");
    const override = fakeProvider("call-adapter");
    const ctx = await context(CALL_MODEL);
    expect(ctx.spec.budget?.perTask).toBeUndefined();
    const outcome = await createAgentLoopExecutor({
      provider: primary.provider, buildTools: () => [], routing: route(primary.provider.id, "agent-model"),
      resolveModelProvider: () => ({ provider: override.provider, routing: route(override.provider.id, "call-model") })
    }).executeTask(ctx);
    expectDenied(outcome, "model_override_unrouted");
    expect(result(outcome).failureReason).toBe("The routed task model override requires per-task hard limits.");
    expect(result(outcome).modelRoutingReceipt).toBeUndefined();
    expect(primary.requests.length + override.requests.length).toBe(0);
  });

  it("a strictly routed override with incomplete per-task hard limits is refused before any model call", async () => {
    const primary = fakeProvider("agent-adapter");
    const override = fakeProvider("call-adapter");
    const ctx = await context(CALL_MODEL);
    const outcome = await createAgentLoopExecutor({
      provider: primary.provider, buildTools: () => [], routing: route(primary.provider.id, "agent-model"),
      resolveModelProvider: () => ({ provider: override.provider, routing: route(override.provider.id, "call-model") })
    }).executeTask({ ...ctx, spec: { ...ctx.spec, budget: { perTask: { maxTokens: 100_000 } } } });
    expectDenied(outcome, "model_override_unrouted");
    expect(result(outcome).failureReason).toBe("The routed task model override requires per-task hard limits.");
    expect(primary.requests.length + override.requests.length).toBe(0);
  });

  it("a call-layer override never falls back to the deployment's fallback providers", async () => {
    const primary = fakeProvider("agent-adapter");
    const override = fakeProvider("call-adapter", Object.assign(new Error("upstream 503"), { status: 503, replaySafe: true }));
    const fallback = fakeProvider("fallback-adapter");
    const outcome = await createAgentLoopExecutor({
      provider: primary.provider, fallbackProviders: [fallback.provider], buildTools: () => [],
      resolveModelProvider: () => override.provider
    }).executeTask(await context(CALL_MODEL));
    expect(outcome.kind).toBe("failed");
    expect(override.requests).toHaveLength(4);
    expect(primary.requests.length + fallback.requests.length).toBe(0);
    expect(result(outcome)).not.toHaveProperty("model");
  });

  it("the agent-layer result names the fallback provider that actually answered", async () => {
    const primary = fakeProvider("agent-adapter", Object.assign(new Error("upstream 503"), { status: 503, replaySafe: true }));
    const fallback = fakeProvider("fallback-adapter");
    const outcome = await createAgentLoopExecutor({
      provider: primary.provider, fallbackProviders: [fallback.provider], buildTools: () => []
    }).executeTask(await context());
    expect(outcome.kind).toBe("completed");
    expect(primary.requests).toHaveLength(4);
    expect(fallback.requests).toHaveLength(1);
    expect(result(outcome).model).toEqual({ providerId: "fallback-adapter", modelId: "fallback-adapter", layer: "agent" });
  });

  it("a verifier that falls back to another provider does not change the answer's model", async () => {
    const answer = "Provider A supplied this answer.";
    const primary = fakeProvider("answer-adapter", {
      content: answer, usage: { inputTokens: 40, outputTokens: 10, totalTokens: 50 },
      raw: { model: "answer-model" }
    });
    const primaryRequests: ModelRequest[] = [];
    const provider: ModelProvider = {
      ...primary.provider,
      async generate(request) {
        primaryRequests.push(request);
        if (request.agent.id === OMEGA_EXECUTED_SPEC_VERIFIER_AGENT_ID) {
          throw Object.assign(new Error("verifier upstream 503"), { status: 503, replaySafe: true });
        }
        return primary.provider.generate(request);
      }
    };
    const fallback = fakeProvider("verifier-adapter", {
      content: JSON.stringify({
        deliverables: [], properties: [],
        statedCheck: { command: "printf verified", expected: { kind: "equals_text", text: "verified" } }
      }),
      usage: { inputTokens: 40, outputTokens: 10, totalTokens: 50 },
      raw: { model: "verifier-model" }
    });
    const ctx = await context();
    const verifierRoot = await mkdtemp(path.join(tmpdir(), "omega-task-model-verifier-"));
    scratch.push(verifierRoot);
    // The composed check captures printf's stdout in a file and emits this marker after comparison.
    // Fake the wrapper's successful output, not the inner command's captured output.
    const verificationExec = vi.fn(async (_input: SandboxVerificationExecInput) => ({
      exitCode: 0, stdout: "OMEGA_V_OK\n", stderr: "", timedOut: false, durationMs: 0
    }));
    const dispose = vi.fn(async () => {});
    // Only the sandbox effects are faked; runtime constructs and executes its real built-in verifier.
    const sandbox = {
      ...ctx.sandbox, kind: "container" as const, supportsIsolatedVerificationAttempts: true as const,
      beginIsolatedVerificationAttempt: vi.fn(async () => ({
        workspace: { ...ctx.workspace, id: "verification-workspace", rootDir: verifierRoot },
        workspaceRoot: "/workspace", exec: verificationExec,
        readFile: async () => "", writeFile: async () => {}, listFiles: async () => [], deleteFile: async () => {},
        dispose
      }))
    };
    const outcome = await createAgentLoopExecutor({
      provider, fallbackProviders: [fallback.provider], buildTools: () => [],
      organs: () => ({ adversarialVerify: { mode: "executed_spec", maxRetries: 0, onError: "block" } })
    }).executeTask({
      ...ctx, sandbox, spec: { ...ctx.spec, sandboxPolicy: { kind: "container" } },
      task: { ...ctx.task, input: { kind: "agent-goal", goal: "Answer briefly. Acceptance check: `printf verified` must print `verified`." } }
    });
    expect(outcome.kind).toBe("completed");
    expect(primary.requests).toHaveLength(1);
    expect(primaryRequests).toHaveLength(5);
    expect(primaryRequests.filter((request) => request.agent.id === OMEGA_EXECUTED_SPEC_VERIFIER_AGENT_ID)).toHaveLength(4);
    expect(fallback.requests).toHaveLength(1);
    expect(fallback.requests[0]?.agent.id).toBe(OMEGA_EXECUTED_SPEC_VERIFIER_AGENT_ID);
    expect(sandbox.beginIsolatedVerificationAttempt).toHaveBeenCalledTimes(1);
    expect(verificationExec).toHaveBeenCalledWith(expect.objectContaining({
      command: "bash", args: ["-lc", expect.stringContaining("printf verified")]
    }));
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(result(outcome).adversarialVerification).toMatchObject({ status: "verified", mode: "executed_spec" });
    expect(result(outcome).finalMessage?.text).toBe(answer);
    expect(result(outcome).model).toEqual({ providerId: "answer-adapter", modelId: "answer-model", layer: "agent" });
  });

  it("the agent-layer result uses the answering provider's response model id", async () => {
    const primary = fakeProvider("agent-adapter", {
      content: "The task is complete.", usage: { inputTokens: 40, outputTokens: 10, totalTokens: 50 },
      raw: { model: "answered-model-version" }
    });
    const outcome = await createAgentLoopExecutor({
      provider: { ...primary.provider, route: { providerId: "agent-vendor", endpointId: "default", modelId: "agent-model" } },
      buildTools: () => []
    }).executeTask(await context());
    expect(outcome.kind).toBe("completed");
    expect(primary.requests).toHaveLength(1);
    expect(result(outcome).model).toEqual({ providerId: "agent-vendor", modelId: "answered-model-version", layer: "agent" });
  });

  it("an agent-layer refusal before dispatch omits the model", async () => {
    const primary = fakeProvider("agent-adapter");
    const outcome = await createAgentLoopExecutor({
      provider: primary.provider, buildTools: () => [], routing: { ...route(primary.provider.id, "agent-model"), priceTable: {} }
    }).executeTask(await context(undefined, true));
    expect(outcome.kind).toBe("failed");
    expect(result(outcome).failureCode).toBe("budget_exceeded");
    expect(primary.requests).toHaveLength(0);
    expect(result(outcome)).not.toHaveProperty("model");
  });

  it("never changes the agent spec", async () => {
    const primary = fakeProvider("agent-adapter");
    const override = fakeProvider("call-adapter");
    const ctx = await context(CALL_MODEL, true);
    const before = structuredClone(ctx.spec);
    const originalSpec = ctx.spec;
    const outcome = await createAgentLoopExecutor({
      provider: primary.provider, buildTools: () => [], routing: route(primary.provider.id, "agent-model"),
      resolveModelProvider: () => ({ provider: override.provider, routing: route(override.provider.id, "call-model") })
    }).executeTask(ctx);
    expect(outcome.kind).toBe("completed");
    expect(result(outcome).model).toEqual(EXPECTED_CALL);
    expect(ctx.spec).toBe(originalSpec);
    expect(ctx.spec).toEqual(before);
  });
});

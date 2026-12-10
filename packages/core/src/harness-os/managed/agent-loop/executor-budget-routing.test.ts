/**
 * The managed agent-loop executor under hard limits, driven for real: transient-failure retry on the same
 * provider, the durable spend ledger (reserve then settle for every physical call), refusal of providers that
 * cannot enforce a hard budget, usage-report refusal, the unreserved-token fuse, and strict model routing
 * (receipt on success, refusal on mismatch or fallback). Only the model is scripted.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { OMEGA_AGENT_TASK_PROTOCOL, OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL } from "../types.js";
import type {
  ManagedAgentSpec,
  ManagedModelSpendReservation,
  ManagedModelSpendSettlement,
  ManagedTaskExecutionContext,
  ManagedTaskRecord,
  ManagedBudgetLimit
} from "../types.js";
import { createManagedAgentSpec } from "../spec.js";
import { createAgentLoopExecutor } from "./executor.js";
import type { MemoryEvent, ModelProvider, ModelRequest, ModelResponse, ToolDefinition } from "../../../index.js";
import { modelRouter } from "../../../framework.js";
import { createRetryingModelProvider } from "../../../model-retry.js";
import { withCallBudget } from "../../../testing/call-budget.js";

const scratch: string[] = [];
afterEach(async () => {
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const usage = { inputTokens: 40, outputTokens: 10, totalTokens: 50 };
const PRICE = { inputPerMillionUsd: 1, outputPerMillionUsd: 4 };
const echo: ToolDefinition = {
  name: "echo", description: "Echoes.", inputSchema: { type: "object", properties: { m: { type: "string" } }, additionalProperties: false },
  execute: async (input) => ({ echoed: String(input["m"] ?? "") })
};

interface Script {
  readonly steps: Array<ModelResponse | Error>;
}

/** A hard-budget-capable paid provider that plays a script and records every physical request. */
function hardProvider(id: string, script: Script, over: Partial<ModelProvider> = {}) {
  const state = { calls: 0, requests: [] as ModelRequest[] };
  const provider: ModelProvider = {
    id,
    supports: ["text"],
    honorsMaxOutputTokens: true,
    billing: "paid",
    hardBudget: { estimateInputTokens: () => 100 },
    async generate(request) {
      state.requests.push(request);
      const step = script.steps[Math.min(state.calls, script.steps.length - 1)]!;
      state.calls += 1;
      if (step instanceof Error) throw step;
      return step;
    },
    ...over
  };
  return { provider, state };
}

const answer = (content: string, u: ModelResponse["usage"] = usage): ModelResponse => ({ content, ...(u === undefined ? {} : { usage: u }) });
const callEcho = (id: string): ModelResponse => ({ content: "", toolCalls: [{ id, name: "echo", arguments: { m: "x" } as never }], usage });
function transient(status: number): Error {
  return Object.assign(new Error(`upstream ${status}`), { status, replaySafe: true });
}

async function context(opts: { budget?: ManagedBudgetLimit; modelRoute?: string; sink?: "none" | "full"; reserveDisposition?: "created" | "existing" } = {}) {
  const rootDir = await mkdtemp(path.join(tmpdir(), "omega-executor-budget-"));
  scratch.push(rootDir);
  const task = {
    protocol: OMEGA_AGENT_TASK_PROTOCOL, id: "task-budget", agentId: "budget-agent", ownerAccountId: "account-budget", title: "Budget", status: "running",
    input: { kind: "agent-goal", goal: "Do the thing." },
    lineage: { protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL, treeId: "tree", rootTaskId: "task-budget", nodeId: "root", kind: "root", depth: 0, childOrdinal: 0, path: ["root"] },
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), stepResults: [], spend: { costUsd: 0, tokens: 0 }
  } as unknown as ManagedTaskRecord;
  const spec: ManagedAgentSpec = createManagedAgentSpec({
    id: task.agentId, name: "Budget", purpose: "Hermetic fixture.", accountId: "account-budget",
    memoryScope: { protocol: "omega-memory-scope-ref/v0", id: "scope", scope: "process", agentId: task.agentId },
    sandboxPolicy: { kind: "local" }, approvalPolicy: { riskyActions: "deny" },
    ...(opts.budget !== undefined ? { budget: { perTask: opts.budget } } : {}),
    ...(opts.modelRoute !== undefined ? { metadata: { modelRoute: opts.modelRoute } } : {})
  });
  const h = {
    attempts: [] as unknown[],
    usages: [] as Array<Record<string, unknown>>,
    reservations: [] as ManagedModelSpendReservation[],
    settlements: [] as Array<{ settlement: ManagedModelSpendSettlement; adjustment: { costUsd: number; tokens: number } }>,
    ctx: undefined as unknown as ManagedTaskExecutionContext
  };
  let mem = 0;
  h.ctx = {
    task, spec, deployment: { processId: "process-budget", version: spec.version },
    workspace: { id: "workspace", rootDir, providerId: "local-fixture", createdAt: "2026-07-23T00:00:00.000Z" },
    sandbox: {
      kind: "local", supportsHostWorkspaceFilesystem: true,
      createWorkspace: async () => { throw new Error("unexpected workspace creation"); },
      destroyWorkspace: async () => {},
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 0 }),
      collectArtifacts: async () => []
    },
    artifacts: undefined,
    appendMemory: () => ({ id: `memory-${++mem}` }) as MemoryEvent,
    recallMemory: async (i: { tokenBudget?: number } | undefined) => ({ protocol: "omega-memory-pack/v0", packedAt: "2026-07-23T00:00:00.000Z", tokenBudget: i?.tokenBudget ?? 1024, tokensUsed: 0, items: [], dropped: [] }),
    verify: async () => { throw new Error("unexpected verification"); },
    requestApproval: async () => ({ status: "approved" }),
    commitStep: async () => {},
    recordModelAttempt: async (a: unknown) => { h.attempts.push(a); return "created"; },
    recordModelUsage: async (u: Record<string, unknown>) => { h.usages.push(u); return "created"; },
    reserveModelSpend: async (r: ManagedModelSpendReservation) => { h.reservations.push(r); return opts.reserveDisposition ?? "created"; },
    settleModelSpend: async (s: ManagedModelSpendSettlement, a: { costUsd: number; tokens: number }) => { h.settlements.push({ settlement: s, adjustment: a }); return "created"; }
  } as unknown as ManagedTaskExecutionContext;
  return h;
}

const FAST_RETRY = { buildTools: () => [echo] };

describe("managed executor: a transient provider failure is retried on the same provider", () => {
  it("a 503 then success completes, with two physical calls and no failure", async () => {
    const { provider, state } = hardProvider("flaky-model", { steps: [transient(503), answer("recovered")] });
    const h = await context();
    const outcome = await createAgentLoopExecutor({ provider, ...FAST_RETRY }).executeTask(h.ctx);
    expect(outcome.kind === "failed" ? outcome.result.failureReason : "").toBe("");
    expect(outcome.kind).toBe("completed");
    expect(state.calls).toBe(2);
    if (outcome.kind === "completed") expect(JSON.stringify(outcome.result.finalMessage)).toContain("recovered");
  }, 30_000);

  it("a non-transient 400 is not retried: one call, a failed task that names the error", async () => {
    const { provider, state } = hardProvider("bad-request-model", { steps: [transient(400)] });
    const h = await context();
    const outcome = await createAgentLoopExecutor({ provider, ...FAST_RETRY }).executeTask(h.ctx);
    expect(state.calls).toBe(1);
    expect(outcome.kind).toBe("failed");
    if (outcome.kind === "failed") {
      expect(outcome.result.failureCode).toBe("executor_failed");
      expect(outcome.result.failureReason).toContain("upstream 400");
    }
  });
});

describe("managed executor: the unreserved usage ledger (no hard budget)", () => {
  it("records one usage per call and refuses a response with no usage report", async () => {
    const { provider } = hardProvider("no-usage-model", { steps: [{ content: "hello" }] });
    const h = await context();
    const outcome = await createAgentLoopExecutor({ provider, ...FAST_RETRY }).executeTask(h.ctx);
    expect(outcome.kind).toBe("failed");
    expect(h.usages).toHaveLength(1);
    expect(h.usages[0]).toMatchObject({ accountingStatus: "missing", providerId: "no-usage-model" });
    if (outcome.kind === "failed") expect(outcome.result.failureReason).toMatch(/missing model usage/u);
  });

  it("refuses an internally inconsistent usage report as invalid", async () => {
    const { provider } = hardProvider("bad-usage-model", { steps: [answer("x", { inputTokens: 1, outputTokens: 1, totalTokens: 99 })] });
    const h = await context();
    const outcome = await createAgentLoopExecutor({ provider, ...FAST_RETRY }).executeTask(h.ctx);
    expect(outcome.kind).toBe("failed");
    expect(h.usages[0]!["accountingStatus"]).not.toBe("reported");
  });

  it("the observed-token fuse stops the drive after the response that crossed it, as budget_exceeded", async () => {
    const { provider, state } = hardProvider("fuse-model", { steps: [callEcho("c1"), callEcho("c2"), answer("done")] });
    const h = await context();
    const outcome = await createAgentLoopExecutor({ provider, ...FAST_RETRY, maxUnreservedTaskTokens: 60 }).executeTask(h.ctx);
    expect(outcome.kind).toBe("failed");
    expect(state.calls).toBe(2);
    if (outcome.kind === "failed") {
      expect(outcome.result.failureCode).toBe("budget_exceeded");
      expect(outcome.result.failureReason).toMatch(/safety fuse/u);
    }
  });

  it("rejects a non-positive fuse when the executor is built", () => {
    const { provider } = hardProvider("p", { steps: [answer("x")] });
    expect(() => createAgentLoopExecutor({ provider, buildTools: () => [], maxUnreservedTaskTokens: 0 })).toThrow(/maxUnreservedTaskTokens/u);
  });
});

describe("managed executor: hard per-task budget", () => {
  const budget: ManagedBudgetLimit = { maxTokens: 100_000, maxCostUsd: 1, maxWallMs: 60_000 };

  it("reserves before and settles after every physical call; the settled charge is the reported usage", async () => {
    const { provider, state } = hardProvider("priced-model", { steps: [callEcho("c1"), answer("done")] });
    const h = await context({ budget });
    const outcome = await createAgentLoopExecutor({ provider, ...FAST_RETRY, modelPriceTable: { "priced-model": PRICE } }).executeTask(h.ctx);
    expect(outcome.kind).toBe("completed");
    expect(state.calls).toBe(2);
    expect(h.reservations).toHaveLength(2);
    expect(h.settlements).toHaveLength(2);
    expect(new Set(h.reservations.map((r) => r.reservationId)).size).toBe(2);
    expect(h.reservations.every((r) => r.providerId === "priced-model" && r.costUsd > 0 && r.inputTokens >= 100)).toBe(true);
    for (const [i, s] of h.settlements.entries()) {
      expect(s.settlement.reservationId).toBe(h.reservations[i]!.reservationId);
      expect(s.settlement.outcome).toBe("completed");
      expect(s.settlement.totalTokens).toBe(50);
      // the refund returns the unused part of the reservation: it can only be negative
      expect(s.adjustment.tokens).toBeLessThan(0);
      expect(s.adjustment.costUsd).toBeLessThan(0);
    }
    if (outcome.kind === "completed") {
      expect(outcome.result.spend.tokens).toBe(100);
      expect(outcome.result.spend.costUsd).toBeCloseTo((40 * 1 + 10 * 4) * 2 / 1_000_000, 10);
    }
  });

  it("a second dispatch of an existing reservation is refused as budget_exceeded before the model is called", async () => {
    const { provider, state } = hardProvider("conflict-model", { steps: [answer("never")] });
    const h = await context({ budget, reserveDisposition: "existing" });
    const outcome = await createAgentLoopExecutor({ provider, ...FAST_RETRY, modelPriceTable: { "conflict-model": PRICE } }).executeTask(h.ctx);
    expect(state.calls).toBe(0);
    expect(outcome.kind).toBe("failed");
    if (outcome.kind === "failed") {
      expect(outcome.result.failureCode).toBe("budget_exceeded");
      expect(outcome.result.failureReason).toMatch(/already exists/u);
    }
  });

  it("a request whose worst case exceeds the token limit is blocked without calling the model", async () => {
    const { provider, state } = hardProvider("tiny-limit-model", { steps: [answer("never")] });
    const h = await context({ budget: { ...budget, maxTokens: 50 } });
    const outcome = await createAgentLoopExecutor({ provider, ...FAST_RETRY, modelPriceTable: { "tiny-limit-model": PRICE } }).executeTask(h.ctx);
    expect(state.calls).toBe(0);
    expect(outcome.kind).toBe("failed");
    if (outcome.kind === "failed") expect(outcome.result.failureCode).toBe("budget_exceeded");
  });

  it("refuses a provider that cannot enforce maxOutputTokens, before any dispatch", async () => {
    const { provider, state } = hardProvider("no-cap-model", { steps: [answer("never")] }, { honorsMaxOutputTokens: false });
    const h = await context({ budget });
    const outcome = await createAgentLoopExecutor({ provider, ...FAST_RETRY, modelPriceTable: { "no-cap-model": PRICE } }).executeTask(h.ctx);
    expect(state.calls).toBe(0);
    expect(outcome.kind).toBe("failed");
    if (outcome.kind === "failed") {
      expect(outcome.result.failureCode).toBe("budget_exceeded");
      expect(outcome.result.failureReason).toMatch(/maxOutputTokens/u);
    }
  });

  it("refuses a provider with no hard input estimator, and a paid provider with no price", async () => {
    const noEstimator = hardProvider("no-estimator-model", { steps: [answer("never")] }, { hardBudget: undefined });
    const h1 = await context({ budget });
    const o1 = await createAgentLoopExecutor({ provider: noEstimator.provider, ...FAST_RETRY, modelPriceTable: { "no-estimator-model": PRICE } }).executeTask(h1.ctx);
    expect(o1.kind).toBe("failed");
    if (o1.kind === "failed") expect(o1.result.failureReason).toMatch(/input-token estimator/u);
    expect(noEstimator.state.calls).toBe(0);

    const unpriced = hardProvider("unpriced-mystery-model", { steps: [answer("never")] });
    const h2 = await context({ budget });
    const o2 = await createAgentLoopExecutor({ provider: unpriced.provider, ...FAST_RETRY }).executeTask(h2.ctx);
    expect(o2.kind).toBe("failed");
    expect(unpriced.state.calls).toBe(0);
  });

  it("ignores an invalid configured price and so refuses to run on it", async () => {
    const { provider, state } = hardProvider("bad-price-model", { steps: [answer("never")] });
    const h = await context({ budget });
    const outcome = await createAgentLoopExecutor({
      provider, ...FAST_RETRY, modelPriceTable: { "bad-price-model": { inputPerMillionUsd: -1, outputPerMillionUsd: Number.NaN } }
    }).executeTask(h.ctx);
    expect(outcome.kind).toBe("failed");
    expect(state.calls).toBe(0);
  });
});

describe("managed executor: strict model routing", () => {
  const budget: ManagedBudgetLimit = { maxTokens: 100_000, maxCostUsd: 1, maxWallMs: 60_000 };
  const routing = (providerId: string, model = "route-model") => ({
    backend: "test", provider: "scripted", model, providerId, priceTable: { [providerId]: PRICE }
  });

  it("stamps a sha256-sealed receipt on the result that names the deployment and the hard limits", async () => {
    const { provider } = hardProvider("routed-model", { steps: [answer("ok")] });
    const h = await context({ budget, modelRoute: "route-model" });
    const outcome = await createAgentLoopExecutor({ provider, ...FAST_RETRY, routing: routing("routed-model") }).executeTask(h.ctx);
    expect(outcome.kind === "failed" ? outcome.result.failureReason : "").toBe("");
    expect(outcome.kind).toBe("completed");
    if (outcome.kind === "completed") {
      const receipt = outcome.result.modelRoutingReceipt!;
      expect(receipt.taskId).toBe("task-budget");
      expect(receipt.processId).toBe("process-budget");
      expect(receipt.providerId).toBe("routed-model");
      expect(receipt.hardLimits.maxTokens).toBe(100_000);
      expect(receipt.integrity.hash).toMatch(/^[0-9a-f]{64}$/u);
    }
  });

  it("charges the rates the receipt attests: the routed price table overrides a different configured one", async () => {
    const { provider } = hardProvider("routed-model", { steps: [answer("ok")] });
    const h = await context({ budget, modelRoute: "route-model" });
    const outcome = await createAgentLoopExecutor({
      provider, ...FAST_RETRY, routing: routing("routed-model"),
      modelPriceTable: { "routed-model": { inputPerMillionUsd: 1000, outputPerMillionUsd: 1000 } }
    }).executeTask(h.ctx);
    expect(outcome.kind === "failed" ? outcome.result.failureReason : "").toBe("");
    expect(outcome.kind).toBe("completed");
    if (outcome.kind === "completed") {
      const receiptRate = outcome.result.modelRoutingReceipt!.priceTable.rates.find((r) => r.providerId === "routed-model")!;
      expect(receiptRate.inputPerMillionUsd).toBe(PRICE.inputPerMillionUsd);
      expect(outcome.result.spend.costUsd).toBeCloseTo((40 * PRICE.inputPerMillionUsd + 10 * PRICE.outputPerMillionUsd) / 1_000_000, 10);
    }
  });

  it("refuses when the authored model differs from the daemon's effective model", async () => {
    const { provider, state } = hardProvider("routed-model", { steps: [answer("never")] });
    const h = await context({ budget, modelRoute: "some-other-model" });
    const outcome = await createAgentLoopExecutor({ provider, ...FAST_RETRY, routing: routing("routed-model") }).executeTask(h.ctx);
    expect(state.calls).toBe(0);
    expect(outcome.kind).toBe("failed");
    if (outcome.kind === "failed") {
      expect(outcome.result.failureCode).toBe("budget_exceeded");
      expect(outcome.result.failureReason).toMatch(/does not match the daemon's effective model/u);
    }
  });

  it("refuses a fallback provider on a strict route", async () => {
    const primary = hardProvider("routed-model", { steps: [answer("never")] });
    const fallback = hardProvider("fallback-model", { steps: [answer("never")] });
    const h = await context({ budget, modelRoute: "route-model" });
    const outcome = await createAgentLoopExecutor({
      provider: primary.provider, fallbackProviders: [fallback.provider], ...FAST_RETRY, routing: routing("routed-model")
    }).executeTask(h.ctx);
    expect(primary.state.calls + fallback.state.calls).toBe(0);
    expect(outcome.kind).toBe("failed");
    if (outcome.kind === "failed") expect(outcome.result.failureReason).toMatch(/canary or fallback/u);
  });

  it("refuses a route when the physical provider is not the routed one", async () => {
    const { provider, state } = hardProvider("physical-model", { steps: [answer("never")] });
    const h = await context({ budget, modelRoute: "route-model" });
    const outcome = await createAgentLoopExecutor({ provider, ...FAST_RETRY, routing: routing("declared-model") }).executeTask(h.ctx);
    expect(state.calls).toBe(0);
    expect(outcome.kind).toBe("failed");
    if (outcome.kind === "failed") expect(outcome.result.failureReason).toMatch(/does not match the physical provider/u);
  });

  it("without a per-task hard limit there is no receipt (and no refusal)", async () => {
    const { provider } = hardProvider("routed-model", { steps: [answer("ok")] });
    const h = await context({ modelRoute: "route-model" });
    const outcome = await createAgentLoopExecutor({ provider, ...FAST_RETRY, routing: routing("routed-model") }).executeTask(h.ctx);
    expect(outcome.kind).toBe("completed");
    if (outcome.kind === "completed") expect(outcome.result.modelRoutingReceipt).toBeUndefined();
  });

  it("refuses an adapter-declared model mismatch even without a receipt budget", async () => {
    const { provider, state } = hardProvider("routed-model", { steps: [answer("unexpected")] }, { requestModel: "other-model" });
    const h = await context({ modelRoute: "route-model" });
    const outcome = await createAgentLoopExecutor({ provider, ...FAST_RETRY, routing: routing("routed-model") }).executeTask(h.ctx);
    expect(state.calls).toBe(0);
    expect(outcome.kind).toBe("failed");
    if (outcome.kind === "failed") {
      expect(outcome.result.failureCode).toBe("budget_exceeded");
      expect(outcome.result.failureReason).toBe("Configured managed model route does not match the model declared by the physical provider adapter.");
      expect(outcome.result.modelRoutingReceipt).toBeUndefined();
    }
  });

  it("checks the physical root model rather than the model on a single-route wrapper", async () => {
    const { provider, state } = hardProvider("routed-model", { steps: [answer("unexpected")] }, { requestModel: "other-model" });
    const wrapper: ModelProvider = Object.create(createRetryingModelProvider(provider), {
      route: { value: { providerId: "scripted", endpointId: "default", modelId: "route-model" } }
    });
    const h = await context({ budget, modelRoute: "route-model" });
    const outcome = await createAgentLoopExecutor({ provider: wrapper, ...FAST_RETRY, routing: routing("routed-model") }).executeTask(h.ctx);
    expect(state.calls).toBe(0);
    expect(outcome.kind).toBe("failed");
    if (outcome.kind === "failed") {
      expect(outcome.result.failureCode).toBe("budget_exceeded");
      expect(outcome.result.failureReason).toContain("model declared by the physical provider adapter");
      expect(outcome.result.modelRoutingReceipt).toBeUndefined();
    }
  });
});

/**
 * Every `vendor:model` provider is a retry wrapper (the default retry, 10-08), and a caller's layer built with
 * `Object.create` over it (`withCallBudget`, a redaction) inherits the wrapper's own records. The executor wraps its
 * provider in a retry wrapper of its own, then places the task gate at each physical attempt. At 881b05ba5 both steps
 * followed the inherited records past the layer and dropped it: its `generate` never ran, so a call cap counted 0 and
 * a redaction never applied. The retry wrapper and the gate now keep a layer that overrides `generate` or `stream`.
 */
describe("managed executor: a caller's layer over a retrying provider still runs", () => {
  const redactingLayer = (inner: ModelProvider) => {
    const layer = { calls: 0, provider: Object.create(inner) as ModelProvider };
    const redact = (request: ModelRequest): ModelRequest => ({
      ...request,
      messages: request.messages.map((m) => (typeof m.content === "string" ? { ...m, content: m.content.replace(/sk-[a-z0-9]+/g, "[redacted]") } : m))
    });
    Object.defineProperty(layer.provider, "generate", { value: (request: ModelRequest) => { layer.calls += 1; return inner.generate(redact(request)); } });
    return layer;
  };

  it("withCallBudget over the retry wrapper counts every call the executor makes", async () => {
    const { provider, state } = hardProvider("layer-model", { steps: [callEcho("c1"), answer("done")] });
    const model = withCallBudget(createRetryingModelProvider(provider), { maxCalls: 5 });
    const h = await context();
    const outcome = await createAgentLoopExecutor({ provider: model, ...FAST_RETRY }).executeTask(h.ctx);
    expect(outcome.kind).toBe("completed");
    expect(state.calls).toBe(2);
    expect(model.calls).toBe(2);
  }, 30_000);

  it("a redaction layer over the retry wrapper runs on every call, so the secret never reaches the vendor", async () => {
    const { provider, state } = hardProvider("redact-model", { steps: [answer("done")] });
    const layer = redactingLayer(createRetryingModelProvider(provider));
    const h = await context();
    (h.ctx.task as unknown as { input: { goal: string } }).input.goal = "My key is sk-abc123; do the thing.";
    const outcome = await createAgentLoopExecutor({ provider: layer.provider, ...FAST_RETRY }).executeTask(h.ctx);
    expect(outcome.kind).toBe("completed");
    expect(layer.calls).toBe(1);
    expect(state.calls).toBe(1);
    expect(JSON.stringify(state.requests.map((q) => q.messages))).not.toContain("sk-abc123");
  }, 30_000);

  it("a hard per-task budget reserves and settles every call through the layer", async () => {
    const { provider, state } = hardProvider("budget-layer-model", { steps: [callEcho("c1"), answer("done")] });
    const model = withCallBudget(createRetryingModelProvider(provider), { maxCalls: 5 });
    const h = await context({ budget: { maxTokens: 100_000, maxCostUsd: 1, maxWallMs: 60_000 } });
    const outcome = await createAgentLoopExecutor({ provider: model, ...FAST_RETRY, modelPriceTable: { "budget-layer-model": PRICE } }).executeTask(h.ctx);
    expect(outcome.kind === "failed" ? outcome.result.failureReason : "").toBe("");
    expect(model.calls).toBe(2);
    expect(h.reservations).toHaveLength(2);
    expect(h.settlements).toHaveLength(2);
  }, 30_000);

  it("a transient failure under the layer is retried by the wrapper under it alone, not again by the executor", async () => {
    const { provider, state } = hardProvider("down-model", { steps: [transient(503)] });
    const layer = redactingLayer(createRetryingModelProvider(provider, { maxRetries: 1, sleep: async () => {} }));
    const h = await context();
    const outcome = await createAgentLoopExecutor({ provider: layer.provider, ...FAST_RETRY }).executeTask(h.ctx);
    expect(outcome.kind).toBe("failed");
    // One policy: the inner wrapper's 2 attempts. Stacked under the executor's own 3 retries it would be 2 x 4.
    expect(state.calls).toBe(2);
    expect(layer.calls).toBe(1);
  }, 30_000);

  it("withCallBudget over a modelRouter (a composite without retry) counts every call", async () => {
    const { provider, state } = hardProvider("router-route", { steps: [answer("done")] });
    const model = withCallBudget(modelRouter({ id: "router-route", providers: [provider] }), { maxCalls: 5 });
    const h = await context();
    const outcome = await createAgentLoopExecutor({ provider: model, ...FAST_RETRY }).executeTask(h.ctx);
    expect(outcome.kind === "failed" ? outcome.result.failureReason : "").toBe("");
    expect(state.calls).toBe(1);
    expect(model.calls).toBe(1);
  }, 30_000);
});

// A call whose model had no price when Studio recorded it is unpriced, with the reason `no-price`, in every number built
// from it: the run's totals, the run analytics window total and its `by=model` group. A model the project's own code
// answers on this machine (a function model) is no exception: with no price it is not counted as a priced call at $0.
// A price set afterwards marks the model `pricedNow` and prices the calls recorded from then on; the earlier call keeps
// its reason. Calls priced from a price you set keep the cost they had.

import { describe, expect, it } from "vitest";
import type { JsonObject, ModelProvider, ModelUsage, WorkflowAgentStepHookContext } from "@omega/core";
import { ProviderRegistry } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { aggregateStudioRunAnalytics, type StudioModelCall, type StudioRunAnalyticsRow } from "@omega/studio-protocol";
import { modelCallRunOptions } from "../calls/model-calls.js";
import { StudioPriceBook } from "../prices/price-book.js";
import { pricedCallEvent } from "../prices/priced-event.js";
import { studioRunTotals } from "./run-totals.js";

const MODEL = "acme:fast";
const USAGE: ModelUsage = { inputTokens: 100, outputTokens: 20, totalTokens: 120 };
const T0 = Date.parse("2026-11-27T10:00:00.000Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();
const ctx = {
  workflowRunId: "wr_1", workflow: { id: "triage" }, traceId: "t_1", node: { id: "assist", kind: "agent" }, runInput: { input: "hello" }
} as unknown as WorkflowAgentStepHookContext;

const stand = () => functionModel({ id: MODEL, respond: () => "synthetic answer" });
function providersOf(...providers: ModelProvider[]) {
  const registry = new ProviderRegistry();
  for (const provider of providers) registry.register(provider);
  return (model: string) => (registry.has(model) ? registry.get(model) : undefined);
}

/** One run's events: one agent step that made one call with MODEL, recorded and priced as Studio does it. */
async function runEvents(runId: string, prices: StudioPriceBook, startMs: number): Promise<Array<{ seq: number; event: JsonObject }>> {
  const calls: StudioModelCall[] = [];
  const hooks = modelCallRunOptions(ctx, { called: async (call) => { calls.push(call); }, delta: async () => {} }, () => T0 + startMs, providersOf(stand()));
  await hooks.onModelResponse({ content: "answer", usage: USAGE }, { runId: `runtime_${runId}`, turn: 0, model: MODEL, agent: { instructions: "Answer." } } as never);
  let seq = 0;
  const ev = (ms: number, kind: string, fields: JsonObject = {}) => ({
    seq: ++seq, event: { kind, timestamp: at(startMs + ms), workflowId: "triage", workflowRunId: `wr_${runId}`, traceId: "t_1", ...fields }
  });
  const called = calls.map((modelCall) => ({ seq: ++seq, event: pricedCallEvent({
    kind: "studio.model.called", timestamp: at(startMs + 200), workflowId: "triage", workflowRunId: `wr_${runId}`, traceId: "t_1",
    nodeId: "assist", nodeKind: "agent", metadata: { modelCall }
  } as never, prices) as unknown as JsonObject }));
  return [ev(0, "workflow.started"), ev(10, "workflow.step.started", { nodeId: "assist" }), ...called,
    ev(900, "workflow.step.finished", { nodeId: "assist" }), ev(1000, "workflow.finished")];
}

const totalsOf = (runId: string, events: Array<{ seq: number; event: JsonObject }>, prices: StudioPriceBook) =>
  studioRunTotals({ runId, status: "succeeded", events, waits: [], now: T0 + 3_600_000, pricedNow: (model) => prices.priceOf(model) !== undefined });

const row = (runId: string, startMs: number, totals: ReturnType<typeof totalsOf>): StudioRunAnalyticsRow => ({
  run: { id: runId, workflowId: "triage", traceId: "t_1", status: "succeeded", createdAt: at(startMs), updatedAt: at(startMs + 1000),
    lastCheckpointId: null, threadId: null, entryId: "triage", project: null } as never,
  totals, feedback: []
});
const QUERY = { since: "2026-11-27T00:00:00.000Z", until: "2026-11-28T00:00:00.000Z", bucket: "day", by: "model" } as const;

describe("a call recorded before its model had a price", () => {
  it("is unpriced with reason no-price in the run totals, the analytics window total and the by=model group", async () => {
    const prices = StudioPriceBook.forStore(":memory:");
    const totals = totalsOf("run_early", await runEvents("early", prices, 0), prices);
    const unpriced = { usd: null, pricedCalls: 0, unpriced: [{ model: MODEL, calls: 1, reason: "no-price", pricedNow: false }] };
    expect(totals.cost).toEqual(unpriced);
    expect(totals.steps.map((step) => step.cost)).toEqual([unpriced]);
    expect(totals.byModel?.map((share) => share.cost)).toEqual([unpriced]);

    const answer = aggregateStudioRunAnalytics([row("run_early", 0, totals)], QUERY);
    const window = { usd: null, pricedCalls: 0, unpricedCalls: 1, unpriced: [{ model: MODEL, calls: 1, reason: "no-price" }] };
    expect(answer.total.cost).toEqual(window);
    const groups = answer.buckets.flatMap((bucket) => bucket.groups);
    expect(groups.map((group) => [group.key, group.cost])).toEqual([[MODEL, window]]);
  });

  it("keeps its reason once a price exists, while a later call is priced from that price", async () => {
    const prices = StudioPriceBook.forStore(":memory:");
    const early = await runEvents("early", prices, 0);
    prices.set(MODEL, { inputPerMillionUsd: 1, outputPerMillionUsd: 2 });
    const late = await runEvents("late", prices, 60_000);
    const earlyTotals = totalsOf("run_early", early, prices), lateTotals = totalsOf("run_late", late, prices);
    expect(earlyTotals.cost).toEqual({ usd: null, pricedCalls: 0, unpriced: [{ model: MODEL, calls: 1, reason: "no-price", pricedNow: true }] });
    // 100 input tokens at $1 per million and 20 output tokens at $2 per million.
    expect(lateTotals.cost).toEqual({ usd: 0.00014, pricedCalls: 1, unpriced: [] });

    const answer = aggregateStudioRunAnalytics([row("run_late", 60_000, lateTotals), row("run_early", 0, earlyTotals)], QUERY);
    expect(answer.total.cost).toEqual({ usd: 0.00014, pricedCalls: 1, unpricedCalls: 1, unpriced: [{ model: MODEL, calls: 1, reason: "no-price" }] });
  });
});

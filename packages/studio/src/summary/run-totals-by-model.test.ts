import type { JsonObject } from "@omega/core";
import {
  getRunTotals, STUDIO_COMPONENT_SCHEMAS, studioCostPico, validateStudioJsonSchema, type StudioModelCall
} from "@omega/studio-protocol";
import { describe, expect, it } from "vitest";
import { startW5 } from "../../e2e/run-protocol-project.js";
import { studioRunTotals } from "./run-totals.js";

const start = Date.parse("2026-10-16T10:00:00Z");
const at = (seq: number) => new Date(start + seq).toISOString();
const event = (seq: number, kind: string, fields: JsonObject = {}) => ({
  seq, event: { kind, timestamp: at(seq), workflowRunId: "wr_1", nodeId: "draft", ...fields }
});
const usage = (inputTokens: number, outputTokens: number, reasoningTokens = 0) =>
  ({ inputTokens, outputTokens, reasoningTokens, totalTokens: inputTokens + outputTokens + reasoningTokens });
const call = (seq: number, model: string, counts: StudioModelCall["usage"], costUsd: number | null) =>
  event(seq, "studio.model.called", { metadata: { modelCall: {
    callId: `c${seq}`, model, turn: seq, startedAt: at(seq - 1), durationMs: 1,
    usage: counts === null ? null : { ...counts }, costUsd, toolCalls: [], content: null
  } } });
const totals = (...calls: ReturnType<typeof call>[]) => studioRunTotals({
  runId: "r1", status: "succeeded", waits: [], now: start + 100, pricedNow: (model) => model === "no-counts",
  events: [event(0, "workflow.step.started"), ...calls, event(90, "workflow.step.finished")]
});
const priced = [call(1, "zeta", usage(5, 2, 1), 1e-12), call(2, "alpha", usage(8, 3), 11e-12), call(3, "zeta", usage(4, 1, 2), 2e-12)];

describe("run totals by model", () => {
  it("combines repeated priced calls in first-used model order", () => {
    const result = totals(...priced);
    expect(result.byModel).toEqual([
      { model: "zeta", calls: 2, tokens: { input: 9, output: 3, reasoning: 3, total: 15, reportedCalls: 2 },
        cost: { usd: 3e-12, pricedCalls: 2, unpriced: [] } },
      { model: "alpha", calls: 1, tokens: { input: 8, output: 3, reasoning: 0, total: 11, reportedCalls: 1 },
        cost: { usd: 11e-12, pricedCalls: 1, unpriced: [] } }
    ]);
    expect(result.byModel?.map(({ model }) => model)).toEqual(result.models);
  });

  it("model rows account for every call, token field, picodollar and unpriced reason in the run", () => {
    const result = totals(...priced, call(4, "alpha", null, null), call(5, "zeta", usage(2, 1), null), call(6, "zeta", null, null));
    const rows = result.byModel ?? [];
    expect(rows).toHaveLength(2);
    expect(rows.reduce((sum, row) => sum + row.calls, 0)).toBe(result.modelCalls);
    for (const key of ["input", "output", "reasoning", "total", "reportedCalls"] as const) {
      expect(rows.reduce((sum, row) => sum + row.tokens[key], 0)).toBe(result.tokens[key]);
    }
    expect(rows.reduce((sum, row) => sum + studioCostPico(row.cost.usd ?? 0), 0)).toBe(studioCostPico(result.cost.usd!));
    expect(rows.reduce((sum, row) => sum + row.cost.pricedCalls, 0)).toBe(result.cost.pricedCalls);
    const unpriced = rows.flatMap((row) => row.cost.unpriced);
    expect(unpriced).toHaveLength(3);
    expect(unpriced).toHaveLength(result.cost.unpriced.length);
    expect(unpriced).toEqual(expect.arrayContaining(result.cost.unpriced));
  });

  it("distinguishes a priced zero from no price and no usage for the other models", () => {
    const result = totals(call(1, "free", usage(2, 1), 0), call(2, "no-rate", usage(4, 2), null), call(3, "no-counts", null, null));
    expect(result.byModel).toMatchObject([
      { model: "free", calls: 1, cost: { usd: 0, pricedCalls: 1, unpriced: [] } },
      { model: "no-rate", calls: 1, cost: { usd: null, pricedCalls: 0, unpriced: [{ model: "no-rate", calls: 1, reason: "no-price", pricedNow: false }] } },
      { model: "no-counts", calls: 1, cost: { usd: null, pricedCalls: 0, unpriced: [{ model: "no-counts", calls: 1, reason: "no-usage", pricedNow: true }] } }
    ]);
  });

  it("sums 0.1 and 0.2 USD calls of one model to exactly 0.3", () => {
    const result = totals(call(1, "m", usage(1, 1), 0.1), call(2, "m", usage(1, 1), 0.2));
    expect(result.byModel?.[0]?.cost.usd).toBe(0.3);
    expect(result.cost.usd).toBe(0.3);
  });

  it("keeps every picodollar of a run past 2^53 picodollars, in the run and its model and step rows", () => {
    // Float picodollars round 16000 + 3e-12 back to 16000; the 3 pico are visible on the binary64 wire.
    const result = totals(...[8000, 8000, 1e-12, 1e-12, 1e-12].map((usd, i) => call(i + 1, "m", usage(1, 1), usd)));
    expect([result.cost.usd, result.byModel?.[0]?.cost.usd, result.steps[0]!.cost.usd]).toEqual([16000.000000000004, 16000.000000000004, 16000.000000000004]);
  });

  it("counts a call whose recorded cost is not a finite number as unpriced instead of failing the run", () => {
    const result = totals(call(1, "m", usage(1, 1), 0.5), call(2, "m", usage(1, 1), Number.NaN), call(3, "m", usage(1, 1), Number.POSITIVE_INFINITY));
    expect(result.cost).toMatchObject({ usd: 0.5, pricedCalls: 1 });
    expect(result.byModel?.[0]?.cost).toMatchObject({ usd: 0.5, pricedCalls: 1, unpriced: [{ model: "m", calls: 2, reason: "no-price" }] });
  });

  it("returns an empty breakdown for a step without model calls", () => {
    expect(totals().byModel).toEqual([]);
  });

  it("serves model rows conforming to the StudioRunTotals wire schema", async () => {
    const w5 = await startW5();
    try {
      const run = await w5.client.run({ entry: "talk", input: "hi" });
      const body = await getRunTotals(w5.client, run.id);
      expect(body.byModel).toHaveLength(1);
      const validate = (value: unknown) => validateStudioJsonSchema({ $ref: "#/components/schemas/StudioRunTotals" }, value,
        { components: { schemas: STUDIO_COMPONENT_SCHEMAS } });
      expect(validate(body)).toEqual([]);
      const { byModel = [], ...withoutRows } = body;
      expect(validate(withoutRows)).toEqual([]);
      expect(validate({ ...body, byModel: [{ ...byModel[0], calls: "one" }] })).not.toEqual([]);
    } finally { await w5.close(); }
  }, 40_000);
});

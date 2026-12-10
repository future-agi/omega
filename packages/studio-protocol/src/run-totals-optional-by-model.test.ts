import { expect, it } from "vitest";
import { aggregateStudioRunAnalytics, studioOpenApiDocument, validateStudioJsonSchema, type StudioRunTotals } from "./index.js";

const since = "2026-03-10T00:00:00.000Z";
const endedAt = "2026-03-10T00:00:01.000Z";
const tokens = { input: 7, output: 3, reasoning: 2, total: 12, reportedCalls: 1 };
const cost = { usd: 0.25, pricedCalls: 1, unpriced: [] };
const totals: StudioRunTotals = {
  runId: "legacy", status: "succeeded", live: false, startedAt: since, endedAt,
  wallMs: 1000, agentMs: 1000, humanWaitMs: 0, idleMs: 0, waits: 0,
  modelCalls: 1, toolCalls: 0, models: ["main"], tokens, cost,
  steps: [{ nodeId: "agent", occurrence: 1, status: "succeeded", startedAt: since, endedAt,
    agentMs: 1000, humanWaitMs: 0, modelCalls: 1, toolCalls: 0, tokens, cost }]
};

it("accepts run totals without per-model rows in the Studio schema", () => {
  const schema = { $ref: "#/components/schemas/StudioRunTotals" };
  expect(validateStudioJsonSchema(schema, totals, studioOpenApiDocument())).toEqual([]);
});

it("assigns a run without per-model rows and its usage to (none)", () => {
  const run = { id: totals.runId, status: totals.status, createdAt: since, updatedAt: endedAt, workflowId: "w",
    traceId: "t", threadId: null, project: null, lastCheckpointId: null, entryId: null };
  const result = aggregateStudioRunAnalytics([{ run, totals, feedback: [] }], {
    since, until: "2026-03-10T01:00:00.000Z", bucket: "hour", by: "model"
  });
  expect(result.total).toMatchObject({ runs: 1, finished: 1, tokens: { input: 7, output: 3, reasoning: 2, total: 12 },
    cost: { usd: 0.25, pricedCalls: 1 } });
  expect(result.buckets).toHaveLength(1);
  expect(result.buckets[0]!.total).toEqual(result.total);
  expect(result.buckets[0]!.groups).toEqual([{ key: "(none)", ...result.total }]);
});

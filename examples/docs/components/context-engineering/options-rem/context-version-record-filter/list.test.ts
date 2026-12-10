// Every field set must match exactly, results come oldest first, `limit` keeps the newest N (and 0
// keeps none), and latest() returns the newest match.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, buildContextPack, createContextVersionRecord, filterContextVersionRecords } from "@omega/core";
import { main } from "./list.ts";

test("filters narrow by exact match and keep the oldest first", async () => {
  assert.deepEqual(await main(), {
    session: ["run_1", "run_2"],
    adaEvals: ["run_3"],
    newestTwo: ["run_3", "run_4"],
    latestForAda: "run_3",
    none: []
  });
});

test("agentId, runId and traceId narrow; limit 0 keeps none", () => {
  const pack = buildContextPack([], { query: "q" });
  const one = agent({ id: "one", name: "One", instructions: "x" }).spec;
  const two = agent({ id: "two", name: "Two", instructions: "x" }).spec;
  const records = [one, two].map((spec, index) =>
    createContextVersionRecord(
      { pack, agent: spec, context: { runId: `run_${index}`, traceId: `trace_${index}`, sessionId: "s", agent: spec } },
      { capturedAt: `2026-09-01T09:0${index}:00.000Z` }
    )
  );
  assert.deepEqual(filterContextVersionRecords(records, { agentId: "two" }).map((r) => r.runId), ["run_1"]);
  assert.deepEqual(filterContextVersionRecords(records, { runId: "run_0" }).map((r) => r.agentId), ["one"]);
  assert.deepEqual(filterContextVersionRecords(records, { traceId: "trace_1" }).map((r) => r.agentId), ["two"]);
  assert.equal(filterContextVersionRecords(records, { limit: 0 }).length, 0, "limit 0 keeps none");
  assert.equal(filterContextVersionRecords(records, { limit: -1 }).length, 0, "a negative limit keeps none");
});

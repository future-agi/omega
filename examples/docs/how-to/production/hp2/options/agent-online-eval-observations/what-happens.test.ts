// Tests what each option of createAgentOnlineEvalObservationsFromEvalSuiteResult does, and the window's
// evaluatedAt, as the "What happens" block on "Run online evals" prints them: observedAt stamps every
// observation, tags replace each case's tags, source is recorded, metadata is merged, and freshness is
// measured back from evaluatedAt (now, when it is left out).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createAgentOnlineEvalObservationsFromEvalSuiteResult,
  createAgentReleaseRecord,
  evaluateAgentReleaseOnlineEvalWindow,
  parseAgentSpec
} from "@omega/core";
import { main } from "./what-happens.ts";

test("what happens under each option", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const lines = await main();
  assert.deepEqual(lines, [
    "no options",
    "  source eval_run, tags [\"orders\"], observed the time of the call",
    "  metadata keys: evalSuiteId, judgeResults",
    "observedAt",
    "  source eval_run, tags [\"orders\"], observed 2026-09-25T11:50:00.000Z",
    "  metadata keys: evalSuiteId, judgeResults",
    "tags: [sampled]",
    "  source eval_run, tags [\"sampled\"], observed the time of the call",
    "  metadata keys: evalSuiteId, judgeResults",
    "source: manual",
    "  source manual, tags [\"orders\"], observed the time of the call",
    "  metadata keys: evalSuiteId, judgeResults",
    "metadata",
    "  source eval_run, tags [\"orders\"], observed the time of the call",
    "  metadata keys: evalSuiteId, judgeResults, batch",
    "evaluatedAt 2026-09-25T12:00:00.000Z, maxObservationAgeMs 30 minutes",
    "  passed: 1 fresh, 0 stale",
    "evaluatedAt 2026-09-25T13:00:00.000Z, maxObservationAgeMs 30 minutes",
    "  failed: 0 fresh, 1 stale"
  ]);
  assert.equal(log.mock.calls.length, lines.length);
});

test("metadata is merged over the judge results, and a window with no evaluatedAt is judged now", () => {
  const agent = parseAgentSpec({ id: "order-desk", name: "Order desk", instructions: "Answer.", model: "echo" });
  const release = createAgentReleaseRecord({ agent, environment: "staging" });
  const result = {
    id: "sampled-questions",
    caseResults: [{ id: "a", runId: "run_a", passed: true, score: 1, tags: ["orders"], judgeResults: [] }]
  } as unknown as Parameters<typeof createAgentOnlineEvalObservationsFromEvalSuiteResult>[1];
  const [merged] = createAgentOnlineEvalObservationsFromEvalSuiteResult(release, result, {
    metadata: { batch: "b1", evalSuiteId: "renamed" }
  });
  assert.deepEqual(merged!.metadata, { evalSuiteId: "renamed", judgeResults: [], batch: "b1" }, "your keys win");

  const before = Date.now();
  const window = evaluateAgentReleaseOnlineEvalWindow(release, [merged!], { maxObservationAgeMs: 60_000 });
  assert.ok(Date.parse(window.evaluatedAt) >= before);
  assert.equal(window.staleObservations, 0, "observed now, judged now: fresh");
});

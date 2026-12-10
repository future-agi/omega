// One run yields a metric row per cutoff; sessionRollup adds a session-granularity result for each
// question, whose recall at k counts k distinct sessions.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./cutoffs-and-rollup.ts";

test("cutoffs and the session roll-up", async () => {
  const { turnsOnly, withSessions } = await main();
  const [only] = turnsOnly.results;
  assert.deepEqual(only!.metrics.map((metric) => metric.k), [1, 2, 4]);
  assert.equal(turnsOnly.results.length, 1, "no roll-up by default");
  assert.deepEqual(withSessions.results.map((result) => result.granularity), ["turn", "session"]);
  const [turn, session] = withSessions.results;
  assert.ok(session!.metrics[0]!.recallAll >= turn!.metrics[0]!.recallAll, "a session hit is never harder than a turn hit");
});

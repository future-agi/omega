// What each EvalRunRecordInput field stores, and what each EvalRunRecordFilter field keeps.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./filter.ts";

test("runs record their suite, version, agent and label; filters combine", async () => {
  const { all, bySuite, byVersion, byAgent, lastOne, shorthand } = await main();
  assert.equal(all.length, 4);
  const byLabel = Object.fromEntries(all.map((run) => [run.label, run]));
  const triageEchoes = byLabel["triage-echoes"];
  const triageShips = byLabel["triage-ships"];
  // A run with suiteRecord names the version; one without only fingerprints the suite it ran.
  assert.deepEqual([triageEchoes!.suiteId, triageEchoes!.suiteVersion, triageEchoes!.passed], ["echoes", 1, true]);
  assert.deepEqual([triageShips!.suiteId, triageShips!.suiteRecordId, triageShips!.passed], ["ships", undefined, false]);
  assert.equal(typeof triageShips!.suiteFingerprint, "string");
  assert.deepEqual([triageEchoes!.agentId, triageEchoes!.agentModel, triageEchoes!.metadata], ["triage", "echo", { build: "2026.09.25" }]);
  // Filters: every field that is set must match. Runs list oldest first (by time, then id).
  const sorted = (labels: readonly (string | undefined)[]) => [...labels].sort();
  assert.deepEqual(sorted(bySuite), ["billing-ships", "triage-ships"]);
  assert.deepEqual(sorted(byVersion), ["billing-echoes", "triage-echoes"]);
  assert.deepEqual(byAgent, ["billing-ships"]);
  // limit keeps the most recent matches: the last echoes run in the registry's own order.
  const echoesRuns = all.filter((run) => run.suiteId === "echoes").map((run) => run.label);
  assert.deepEqual(lastOne, echoesRuns.slice(-1));
  // A string is a suiteId, normalized like a saved one.
  assert.deepEqual(shorthand, bySuite);
});

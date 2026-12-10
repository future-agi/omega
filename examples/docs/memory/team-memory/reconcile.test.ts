// Two clusters get summary proposals, the flagged pair keeps the more important record, the often
// recalled runbook is strengthened by the capped delta, and nothing in the store changes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./reconcile.ts";

test("reconciliation proposes and never applies", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "summary: [Abstract of 2 related memories] Deploy window is Thursday. [topics: deploys]",
    "summary: [Abstract of 2 related memories] Queue backlog cleared after a worker restart. [topics: incident, queue]",
    'keep "Deploy window is Thursday.", flag "Deploy window is Tuesday." (prefer_reliable)',
    "importance 0.5 -> 0.65 (strengthen_frequent)",
    "applied: false; records in the store: 5"
  ]);
  assert.deepEqual(result.summary, { abstractionCount: 2, contradictionCount: 1, reweightingCount: 1, totalProposals: 4 });
  assert.ok(result.allProposals.every((proposal) => proposal.applied === false && proposal.reversible === true));
});

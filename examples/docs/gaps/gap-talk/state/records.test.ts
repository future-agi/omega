// The communication records: each constructor fills an id and a time, copies what it is given, and
// the records, written as trace events, summarise into peers, counts and routes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./records.ts";

test("records become a communication trace", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { lease, task, ask, counter, promise, decision, concern, summary } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "peers: critic, critic:critic, lead, lead:owner, worker",
    'counts: {"messages":1,"tasks":1,"leases":1,"commitments":1,"negotiations":1,"decisions":1}',
    "busiest route: lead -> worker, context, message, task"
  ]);
  assert.match(lease.id, /^lease_/);
  assert.match(task.id, /^task_/);
  assert.deepEqual(task.budget, { maxToolCalls: 20, maxCostUsd: 0.5 }, "a budget is carried as given");
  assert.equal(task.createdAt, task.updatedAt);
  assert.equal(ask.contentSummary, "Please take the rounding fix; tests must pass.", "a summary is derived");
  assert.equal(counter.kind, "counter");
  assert.deepEqual(promise.evidenceRefs, ["ci:run/481"]);
  assert.deepEqual(decision.dissentRefs, [concern.id], "the decision cites the dissent it captured");
  assert.equal(summary.counts.societies, 1);
  assert.equal(summary.counts.deliberations, 1);
});

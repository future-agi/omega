// What each AgentReleaseFilter field keeps, and the order `limit` counts in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./history.ts";

test("every set field must match; releases sort by agent, then environment, then time", async () => {
  const result = await main();
  // By agent: sorted by environment name, then time, so development < production < staging.
  assert.deepEqual(result.summarizer, [
    "summarizer development ready",
    "summarizer production promoted",
    "summarizer production rolled_back",
    "summarizer staging promoted"
  ]);
  assert.deepEqual(result.production, ["summarizer production promoted", "summarizer production rolled_back"]);
  assert.deepEqual(result.promoted, ["summarizer production promoted", "summarizer staging promoted"]);
  // A release with no contract under the development policy waits for review.
  assert.deepEqual(result.waiting, ["triage development review_required"]);
  // With the agent and environment named, limit: 1 is the newest record there: the rollback.
  assert.deepEqual(result.lastLive, ["summarizer production rolled_back"]);
  // With nothing else set, limit: 1 is the last in sort order: the alphabetically last agent.
  assert.deepEqual(result.lastOverall, ["triage development review_required"]);
});

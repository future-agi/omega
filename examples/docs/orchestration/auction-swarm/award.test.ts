// Every bidder bids once; the writer and the editor tie on confidence, and the writer's lower estimate
// wins. Only the writer runs the task, in a session derived from the caller's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./award.ts";

test("the best bid that meets the reserve runs the task", async () => {
  const result = await main();
  assert.equal(result.winner, "writer");
  assert.equal(result.fallback, false);
  assert.equal(result.text, "writer: three short paragraphs.");
  assert.equal(result.sessionId, "launch/award/writer");
  assert.deepEqual(result.bids, [
    { agentId: "translator", confidence: 0.4, score: 0.4 },
    { agentId: "writer", confidence: 0.9, estimate: 3, plan: "Outline, draft, trim.", score: 0.9 },
    { agentId: "editor", confidence: 0.9, estimate: 5, score: 0.9 }
  ]);
  assert.deepEqual(result.failures, []);
  assert.deepEqual(result.calls.filter((call) => call.bid).map((call) => call.agent).sort(), ["editor", "translator", "writer"]);
  assert.deepEqual(result.calls.filter((call) => !call.bid), [{ agent: "writer", bid: false }]);
});

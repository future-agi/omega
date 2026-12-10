// Final-response failures: an empty turn gets one no-tool retry, a tool call on a final-response
// turn is skipped once, and the second of either fails the run. More turns let the same model finish.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OmegaFinalResponseRequiredError } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { installReplayFetch, replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./turns.ts";
import { emptyTwice, toolsOnly } from "./what-you-see.ts";

test("two empty turns: the second is a no-tool retry, then the run fails with empty_response", async (t) => {
  const said = t.mock.method(console, "error", () => {});
  const replay = installReplayFetch(emptyTwice);
  try {
    await assert.rejects(main(), (error: unknown) => error instanceof OmegaFinalResponseRequiredError && error.reason === "empty_response");
  } finally {
    replay.restore();
  }
  replay.assertDone();
  assert.equal(replay.requests[1]!.body.tool_choice, "none", "the retry turn may not call tools");
  assert.deepEqual(said.mock.calls.map((call) => call.arguments), [["OMEGA_FINAL_RESPONSE_REQUIRED: empty_response at turn 1"]]);
});

test("maxTurns 2 and a model that only calls tools: four requests, the third call is skipped, the fourth fails", async (t) => {
  t.mock.method(console, "error", () => {});
  const replay = installReplayFetch(toolsOnly);
  try {
    await assert.rejects(main(2), { name: "OmegaFinalResponseRequiredError", reason: "tool_call_during_finalization" });
  } finally {
    replay.restore();
  }
  replay.assertDone();
  assert.equal(replay.requests.length, 4);
  assert.equal(replay.requests[2]!.body.tool_choice, "none");
  const skipped = replay.requests[3]!.view.toolResults.at(-1)!.output;
  assert.match(skipped, /Tool call skipped: final-response turns do not execute tools/);
});

test("the fix: with turns to spare, the same model searches and answers", async () => {
  const answer = "Install Omega with pnpm.";
  const fixture = {
    exchanges: [
      replyExchange(MODELS.openai, { toolCalls: [{ id: "call_1", name: "search_docs", arguments: { query: "install" } }], id: "01" }),
      replyExchange(MODELS.openai, { text: answer, id: "02" }, { toolResultIncludes: ["Install with pnpm."] })
    ]
  };
  const { result } = await withReplay(fixture, () => main());
  assert.equal(result, answer);
});

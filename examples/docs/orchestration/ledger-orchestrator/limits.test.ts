// The first run stalls once and replans (maxStalls 1), then finishes; the second runs out of
// decisions after one member turn (maxTurns 1); the third never reaches the model.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.js";
import { main } from "./limits.ts";

const decide = (patch: Record<string, unknown>) => JSON.stringify({
  requestSatisfied: false, inLoop: false, progressMade: true,
  nextSpeaker: "researcher", instruction: "Read the upload config.", ...patch
});
const replies = [
  // Run 1: plan, a stalled decision, the member, the replan, a satisfied decision, the answer.
  JSON.stringify({ facts: [], plan: ["Ask the researcher"] }),
  decide({ progressMade: false }),
  "The config file was not found.",
  JSON.stringify({ facts: ["No config file"], plan: ["Answer from the defaults"] }),
  decide({ requestSatisfied: true, instruction: "" }),
  "Uploads retry three times by default.",
  // Run 2: plan, one decision that is not satisfied, the member; then MAX_TURNS.
  JSON.stringify({ facts: [], plan: ["Ask the researcher"] }),
  decide({}),
  "Retries: 3."
];

test("a stall replans, the decision limit throws MAX_TURNS, a bad option throws INVALID_OPTIONS",
  async () => {
    const { result, requests } = await withReplay(
      { exchanges: replies.map((text) => replyExchange(MODELS.openai, { text })) },
      main
    );
    assert.deepEqual(result, {
      replans: 1,
      plan: ["Answer from the defaults"],
      turns: 1,
      limited: "MAX_TURNS",
      invalid: "INVALID_OPTIONS"
    });
    assert.equal(requests.length, 9);
    assert.ok(JSON.stringify(requests[3]!.view).includes("Rewrite the task ledger"));
    assert.ok(JSON.stringify(requests[3]!.view).includes("The config file was not found."));
  });

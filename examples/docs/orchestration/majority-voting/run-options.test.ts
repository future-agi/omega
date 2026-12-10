// The first vote sends the explicit history to both voters. The two refusals happen before any
// request. The last vote's requests get a 401, so both voters fail and the vote throws
// OmegaMajorityVotingAllFailedError.
import assert from "node:assert/strict";
import { test } from "node:test";
import { lastUserText, withRoutedReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./run-options.ts";

test("run options, refusals and an all-failed vote", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await withRoutedReplay(MODELS.openai, (view) => {
    if (lastUserText(view) === "Is the deploy green?") return { status: 401, message: "Incorrect API key provided." };
    return { text: "Yes." };
  }, main);
  const green = requests.filter((request) => lastUserText(request.view) === "Is the build green?");
  assert.equal(green.length, 2);
  for (const request of green) {
    assert.ok(request.view.messages.some((message) => message.text === "The build is on main."));
  }
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'voted: "Yes." (majority)',
    "refused: Majority voting with a sessionId requires explicit pre-vote history (use [] for no history); " +
      "implicit threadStore history cannot be safely shared.",
    "refused: Majority voting cannot restore run-scoped pendingToolTurn, receiptCarry or handoffResume; " +
      "use app.run instead.",
    "majority_voting_all_failed: ada, bo"
  ]);
});

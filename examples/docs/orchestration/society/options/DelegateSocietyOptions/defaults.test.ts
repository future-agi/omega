// The tool's own defaults: contract-net spreads the two lanes, one peer reply per lane is a model
// call; direct, maxPeerRounds 0, defaultRoles, a flat bidder, a vague planner (whose fallback lanes the
// answer reports as planSubstituted) and minimumMemberResults each change what runs; "debate" with debateFanOut, debateRounds and debateJudge
// has two members answer each lane once and the judge pick the answer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./defaults.ts";

test("delegate_to_society defaults and what each option changes", async () => {
  const result = await main();
  assert.deepEqual(result.defaults, {
    lanes: ["prices:candidate-1-researcher", "limits:candidate-0-manager"],
    memberModelCalls: 2
  });
  assert.deepEqual(result.direct.lanes, ["prices:candidate-1-researcher", "limits:candidate-1-researcher"]);
  assert.equal(result.noPeerRound.memberModelCalls, 0);
  assert.deepEqual(result.namedRoles.lanes, ["prices:candidate-0-pricing", "limits:candidate-1-limits"]);
  assert.deepEqual(result.flatBids.lanes, ["prices:candidate-0-manager", "limits:candidate-0-manager"]);
  assert.deepEqual(result.vaguePlan.lanes.map((lane) => lane.split(":")[0]), ["subtask-1", "subtask-2"]);
  assert.deepEqual(result.vaguePlanThreeLanes.lanes.map((lane) => lane.split(":")[0]),
    ["subtask-1", "subtask-2", "subtask-3"]);
  // The fallback lanes are not a plan: the answer says so.
  assert.equal(result.vaguePlan.planSubstituted, true); assert.equal(result.vaguePlan.memberModelCalls, 1); // the role proposal (roles unset)
  assert.equal(result.vaguePlanThreeLanes.planSubstituted, true); assert.equal(result.vaguePlanThreeLanes.memberModelCalls, 1);
  assert.equal(result.defaults.planSubstituted, undefined);
  // A debate keeps the direct owner; two members answer each lane in one round, and the judge picks.
  assert.deepEqual(result.debate.lanes, result.direct.lanes);
  assert.deepEqual(result.debate.answers, [
    "prices:candidate-1-researcher", "prices:candidate-0-manager",
    "limits:candidate-1-researcher", "limits:candidate-0-manager"
  ]);
  assert.deepEqual(result.debate.judged, ["prices", "limits"]);
});

// The effect of each GoalStackOptions bound.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./bounds.ts";

test("open frames, closed history and goal length are bounded", async () => {
  const { openAfterPush, closedAfterPush, closedAtEnd } = await main();

  // maxOpenFrames 2: the third push abandons the oldest open frame.
  assert.deepEqual(openAfterPush.map((frame) => frame.goal), ["Read page 1", "Read page 2"]);
  // maxGoalChars 24: the first goal was cut to 24 characters; the forced close is noted.
  assert.deepEqual(closedAfterPush, [{
    id: "g1",
    goal: "Read the whole report an",
    openedTurn: 0,
    status: "abandoned",
    lastProgressTurn: 2,
    note: "collapsed: open-frame cap"
  }]);
  // maxClosedHistory 2: after two more closures, the oldest closure is dropped.
  assert.deepEqual(closedAtEnd.map((frame) => `${frame.id} ${frame.status}`), ["g3 done", "g2 done"]);
});

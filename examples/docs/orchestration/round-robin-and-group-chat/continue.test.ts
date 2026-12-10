// A follow-up run carries the earlier task and turns, numbers its rounds after the saved ones, and in a
// group chat the last speaker takes the recency penalty on the first continued turn.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./continue.ts";

test("continue a conversation", async () => {
  assert.deepEqual(await main(), {
    roundRobin: {
      secondRounds: [2, 2],
      roundsRun: 1,
      savedTurns: 4,
      seen: [
        '[task 1] user: "Draft the note."',
        '[round 1] writer: "Echo: Task: D',
        '[round 1] editor: "Echo: Task: D'
      ]
    },
    groupChat: {
      firstSpeaker: "planner",
      secondSpeaker: "critic",
      secondTurn: 2,
      earlierTasks: ["Draft the note."]
    }
  });
});

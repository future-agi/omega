// onMemberEvent streams assigned/completed per subtask; memberTaskLifecycle wraps each member task
// with awaited before/after calls, and a throw from beforeTask rejects the run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runSociety } from "@omega/core";
import { base, CANDIDATES, GOAL } from "../crew.ts";
import { main } from "./events.ts";

test("the member stream and the task lifecycle", async () => {
  const result = await main();
  assert.deepEqual(result.stream, [
    "member.assigned ana research",
    "member.completed ana research",
    "member.assigned cy review",
    "member.completed cy review"
  ]);
  assert.deepEqual(result.lifecycle, [
    "before sqlite-desk:member-task:1 (research)",
    "after sqlite-desk:member-task:1 completed",
    "before sqlite-desk:member-task:2 (review)",
    "after sqlite-desk:member-task:2 completed"
  ]);
  assert.equal(result.refused, "task ledger unavailable");
});

test("a throwing onMemberEvent handler does not stop the run", async () => {
  const result = await runSociety(GOAL, CANDIDATES, {}, {
    ...base(),
    onMemberEvent: () => { throw new Error("dashboard crashed"); }
  });
  assert.equal(result.status, "completed");
});

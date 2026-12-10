// Delegated-work sessions, keyless: a real supervised subagent run (a Node one-liner) becomes a
// delegated-work session with its replay reference, and its events close the worker's commitment.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createDelegatedWorkSession, createOmegaCodeReviewReceipt } from "@omega/core";
import { main } from "./sessions.ts";

export const EXPECTED = [
  "session: succeeded, runtime terminal_worker",
  "worker subagent:fixer -> integrator agent:lead",
  "transcript: 1 replay ref, 1 patch",
  "  agent.task.delegated: succeeded",
  "  agent.message.sent: delegation",
  "  agent.commitment.updated: fulfilled",
  "  agent.task.completed: succeeded",
  "  agent.commitment.updated: fulfilled"
];

test("a supervised subagent run becomes a delegated-work session", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { record, session } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(session.sessionId, `delegated-work-${record.id}`);
  assert.deepEqual(session.transcriptRefs, [`omega://subagent-sessions/${record.id}/replay`]);
  assert.equal(session.planId, "greet-fixes");
  assert.equal(session.workItemId, "typo");
});

test("a review of a session that ended badly requests changes even with no findings", () => {
  const session = createDelegatedWorkSession({ sessionId: "lane-x", objective: "x", status: "timed_out" });
  const review = createOmegaCodeReviewReceipt({ session });
  assert.equal(review.status, "changes_requested");
  assert.deepEqual(review.requiredChanges, ["worker session lane-x ended timed_out"]);
  const unrun = createOmegaCodeReviewReceipt({
    session: createDelegatedWorkSession({ sessionId: "lane-y", objective: "y", status: "succeeded" }),
    commands: [{ cmd: "node check.js" }]
  });
  assert.equal(unrun.commands[0]?.status, "not_run", "a command with no exit code is recorded as not run");
  assert.equal(unrun.status, "approved", "and does not block approval");
});

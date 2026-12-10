// Start and cancel ask for approval by default, status and replay never do; with approval "never" the
// lead starts a session, and it lands in the supervisor you passed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./session-tools.ts";

test("the session tools and their approvals", async () => {
  const result = await main();
  assert.deepEqual(result.tools, ["subagent_session_start", "subagent_session_status", "subagent_session_replay", "subagent_session_cancel"]);
  assert.deepEqual(result.defaultApproval, [
    "subagent_session_start: on-risk",
    "subagent_session_status: never",
    "subagent_session_replay: never",
    "subagent_session_cancel: on-risk"
  ]);
  assert.equal(result.started, "running");
  assert.equal(result.inYourSupervisor, "reviewer succeeded");
});

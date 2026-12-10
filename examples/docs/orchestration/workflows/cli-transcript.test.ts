// The CLI walk-through: validate passes, run stops waiting at the approval, the queue lists it,
// approve finishes the same run in place, and resume refuses a run that already succeeded.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./cli-transcript.ts";

test("omega workflow validate, run, approvals, approve, list and resume", () => {
  const text = main().join("\n");
  const blocks = text.split("\n\n$ ");
  assert.equal(blocks.length, 6);
  assert.match(blocks[0]!, /Validation: ready\n.*\n\(exit 0\)$/);
  assert.match(blocks[1]!, /Status: waiting/);
  assert.match(blocks[1]!, /\(exit 0\)$/);
  assert.match(blocks[2]!, /Approvals: 1\n\n- <workflow_run> approval=release-manager workflow=release-notes node=sign-off/);
  assert.match(blocks[3]!, /Status: succeeded[\s\S]*Continuations: 1/);
  assert.match(blocks[3]!, /Output: \{"notes":"Echo: Faster cold start; fixes the login loop","approved":true\}/);
  assert.match(blocks[4]!, /Runs: 1\n\n- <workflow_run> succeeded workflow=release-notes/);
  assert.match(blocks[5]!, /already succeeded; there is nothing to resume\.\n\(exit 1\)$/);
});

// Each tenant-bound record reaches only a run carrying the matching id; a run with none gets only
// what is not tenant-bound. With no sessionId, the runtime generates a new one per run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer } from "../../replies.ts";
import { main } from "./identity.ts";

test("userId, orgId and workspaceId open exactly their own scopes", async () => {
  const exchanges = [answer("01", "Full refund within 30 days."), answer("02", "Full refund within 30 days."), answer("03", "I have no policy noted.")];
  const { result, requests } = await withReplay({ exchanges }, main);
  const recalled = (run: { memoriesRecalled?: { scope: string }[] }) => run.memoriesRecalled?.map((r) => r.scope).sort();

  assert.deepEqual(recalled(result.ada), ["org", "user", "workspace"]);
  assert.deepEqual(recalled(result.bob), ["org"]);
  assert.equal(result.anonymous.memoriesRecalled, undefined);
  assert.equal(
    requests[2]!.view.system,
    "Answer in one sentence.\n\nMemory context:\nIf the question requires a remembered fact missing from the conversation, reply exactly: not in memory"
  );
  assert.equal(result.ada.sessionId, "desk-7");
  assert.match(result.bob.sessionId, /^session_/);
  assert.notEqual(result.bob.sessionId, result.anonymous.sessionId);
});

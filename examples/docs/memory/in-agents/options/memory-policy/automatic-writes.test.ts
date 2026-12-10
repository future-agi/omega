// The write flags decide which turns are stored; tags stamp them. Every automatic record is
// session-scoped, importance 0.3, owned by the run's user and agent, with the run's orgId and workspaceId and no kind.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer } from "../../replies.ts";
import { main } from "./automatic-writes.ts";

test("writeUserMessages, writeAssistantMessages and tags shape the automatic records", async () => {
  const reply = "Noted: you are staying at the Alfama Inn.";
  const exchanges = [answer("01", reply), answer("02", reply), answer("03", reply)];
  const { result } = await withReplay({ exchanges }, main);

  const [stored] = result.userOnly.memoriesWritten;
  assert.equal(result.userOnly.memoriesWritten.length, 1);
  assert.equal(stored!.content, "My hotel is the Alfama Inn.");
  assert.equal(stored!.scope, "session");
  assert.equal(stored!.sessionId, "trip-1");
  assert.equal(stored!.ownerId, "ada");
  assert.equal(stored!.agentId, "notes");
  assert.equal(stored!.importance, 0.3);
  assert.deepEqual(stored!.tags, ["trip"]);
  const timestamp = (stored!.metadata as { source?: { timestamp?: string } }).source?.timestamp;
  assert.match(timestamp ?? "", /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.deepEqual(stored!.metadata, { runId: result.userOnly.id, source: { timestamp }, turnRole: "user" });
  assert.equal(stored!.kind, undefined);
  assert.equal(stored!.orgId, "acme");
  assert.equal(stored!.workspaceId, "travel");

  assert.deepEqual(result.both.memoriesWritten.map((r) => r.content), ["My flight lands at 14:20.", reply]);
  assert.ok(result.both.memoriesWritten.every((r) => r.tags.length === 1 && r.tags[0] === "conversation"));
  assert.deepEqual(result.neither.memoriesWritten, []);
});

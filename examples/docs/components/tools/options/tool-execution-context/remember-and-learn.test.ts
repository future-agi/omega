// context.remember writes the record exactly as the tool builds it to the app's memory store, whatever
// the agent's memory policy; context.learn records a learning item unless the agent's learning is off.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./remember-and-learn.ts";

const MODEL = "openai:gpt-4o-mini";
const CALL = { id: "call_01", name: "save_preference", arguments: { preference: "invoices by email" } };
const RECORDED = [
  replyExchange(MODEL, { id: "01", toolCalls: [CALL] }),
  replyExchange(MODEL, { id: "02", text: "Noted: invoices by email." })
];

test("remember stores the record as built, with no session or agent id added", async () => {
  const { result: run } = await withReplay({ exchanges: RECORDED }, () => main());
  const { result, stored } = run;
  assert.equal(stored.length, 1, "the agent has no memory policy, and the tool's write still lands");
  const [record] = stored;
  assert.equal(record!.scope, "user");
  assert.equal(record!.ownerId, "user-42");
  assert.equal(record!.content, "invoices by email");
  assert.deepEqual(record!.tags, ["preference"]);
  assert.equal(record!.importance, 0.8);
  assert.equal(record!.sessionId, undefined, "remember adds no session id");
  assert.equal(record!.agentId, undefined, "remember adds no agent id");
  assert.equal(typeof record!.id, "string");
  assert.deepEqual(result.memoriesWritten.map((written) => written.id), [record!.id]);
  assert.deepEqual(result.toolResults[0]!.content, { memoryId: record!.id, learned: "candidate" });
});

test("learn records a candidate item; the tool's success is recorded as well", async () => {
  const { result: run } = await withReplay({ exchanges: RECORDED }, () => main());
  const contents = run.result.learningItems.map((item) => [item.status, item.content]);
  assert.deepEqual(contents, [
    ["candidate", "The user prefers: invoices by email"],
    ["candidate", "Tool save_preference succeeded for arguments linked to call call_01."]
  ]);
});

test("with learning off, learn records nothing and returns undefined; remember still writes", async () => {
  const { result: run } = await withReplay({ exchanges: RECORDED }, () => main("off"));
  assert.deepEqual(run.result.learningItems, []);
  assert.deepEqual(run.result.toolResults[0]!.content, {
    memoryId: run.stored[0]!.id,
    learned: "nothing"
  });
  assert.equal(run.stored.length, 1);
});

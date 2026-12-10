// The run options reach the tool's context, and the tool's result, built from them, reaches the model.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./smallest-example.ts";
import { RECORDED, main as noKey } from "./smallest-example-no-key.ts";

test("userId, sessionId and metadata reach the tool's context", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);
  assert.deepEqual(result.toolResults[0]?.content, { userId: "user-7", sessionId: "support-42", plan: "pro" });
  assert.equal(result.sessionId, "support-42");
  assert.equal(requests[1]!.view.toolResults[0]!.output, '{"userId":"user-7","sessionId":"support-42","plan":"pro"}');
});

test("the no-key runner prints what the tool saw and the answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'tool saw: {"userId":"user-7","sessionId":"support-42","plan":"pro"}',
    "answer: You are on the pro plan."
  ]);
});

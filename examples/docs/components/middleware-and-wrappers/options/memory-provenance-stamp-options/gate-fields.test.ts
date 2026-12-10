// The gate fields appear in the stamp only when the wrapper sets them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./gate-fields.ts";

test("sessionId, reviewId and gateStatus are recorded when set", async (t) => {
  t.mock.method(console, "log", () => {});
  const { gated } = await main();
  assert.deepEqual([gated?.source, gated?.sessionId, gated?.reviewId, gated?.gateStatus], [
    "tool",
    "chat-7",
    "review-1",
    "admitted"
  ]);
});

test("a wrapper with no options stamps only source unknown and the time", async (t) => {
  t.mock.method(console, "log", () => {});
  const { bare } = await main();
  assert.equal(bare?.source, "unknown");
  assert.equal(typeof bare?.writtenAt, "string");
  for (const field of ["writerAgentId", "sessionId", "reviewId", "gateStatus", "note"] as const) {
    assert.equal(bare?.[field], undefined, field);
  }
});

test("prints the recorded fields of each stamp", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'gated  {"source":"tool","sessionId":"chat-7","reviewId":"review-1","gateStatus":"admitted"}',
    'bare   {"source":"unknown"}'
  ]);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./mongodb-thread-store.ts";

test("keeps a conversation in order, then clears it", async () => {
  const result = await main();
  assert.deepEqual(result.thread.map((message) => message.role), ["user", "assistant"]);
  assert.equal(result.remaining, 0);
  assert.equal(result.indexName, "omega_thread_session_seq");
});

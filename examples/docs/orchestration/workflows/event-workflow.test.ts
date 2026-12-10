// Three part events join into one stop event, and run() returns its data with the final state.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./event-workflow.ts";

test("collectEvents joins three part events into the stop event", async () => {
  const { data, state } = await main();

  assert.deepEqual(data, { topic: "ice", parts: ["intro", "body", "close"] });
  assert.deepEqual(state, { topic: "ice" });
});

// The result keeps the full 9000-character answer; the aggregator's prompt carries 8000 of them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./answer-cap.ts";

test("answers are capped in the forwarded prompt only", async () => {
  assert.deepEqual(await main(), { cap: 8000, agentId: "writer", kept: 9000, forwarded: 8000, truncated: true });
});

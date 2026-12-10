// The abort takes effect before the next event is handled; without it the stream is collected whole.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelStreamEvent } from "@omega/core";
import { main } from "./abort.ts";

async function* threeDeltas(): AsyncIterable<ModelStreamEvent> {
  for (const text of ["one", " two", " three"]) yield { kind: "model.stream.delta", content: text };
  yield { kind: "model.stream.completed", response: { content: "one two three" } };
}

test("aborting after two deltas stops before the third", async () => {
  assert.deepEqual(await main(threeDeltas(), 2), {
    seen: ["model.stream.delta", "model.stream.delta"],
    stopped: "enough text"
  });
});

test("a limit the stream never reaches: collected whole", async () => {
  const result = await main(threeDeltas(), 10);
  assert.equal(result.stopped, null);
  assert.equal(result.seen.length, 4);
});

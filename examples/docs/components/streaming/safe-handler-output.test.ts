// Pins the lines the safe-handler output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./safe-handler-output.ts";

test("each failed render is reported, and the run still answers", async () => {
  assert.deepEqual(await main(), [
    "stderr: render failed: screen gone",
    "stderr: render failed: screen gone",
    "answer: Lisbon is the capital of Portugal."
  ]);
});

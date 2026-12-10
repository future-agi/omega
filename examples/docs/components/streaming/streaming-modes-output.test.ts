// Pins the lines the `streaming` output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./streaming-modes-output.ts";

test("each mode: what it sends and which events the callback sees", async () => {
  assert.deepEqual(await main(), [
    "openai auto     streaming request events: started, delta x2, completed (+9 raw)",
    "openai off      plain request     events: (none)",
    "openai required streaming request events: started, delta x2, completed (+9 raw)",
    "echo   auto     no request        events: started, delta, completed",
    "echo   required refused: Model provider echo does not support streaming."
  ]);
});

// Template: the test beside a model-view script. It pins the lines the page's block shows, so a
// change to what the model receives fails here as well as in the page's output-of check.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./model-view.ts";

test("the model sees the instructions, the add tool and, on the second request, its result", async () => {
  assert.deepEqual(await main(), [
    "request 1: gpt-4o-mini",
    "system: Use the add tool.",
    "tools: add",
    "user: What is 27 + 15?",
    "",
    "request 2: gpt-4o-mini",
    "system: Use the add tool.",
    "tools: add",
    "user: What is 27 + 15?",
    'tool result call_01: {"sum":42}'
  ]);
});

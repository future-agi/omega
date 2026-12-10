// Pins the lines the "Use a registry directly" output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./registry-output.ts";

test("loose runs the body on bad input, strict refuses it, an unknown name fails", async () => {
  assert.deepEqual(await main(), [
    'loose   add {"a":"2","b":3}: ok -> {"sum":"23"}',
    'strict  add {"a":"2","b":3}: failed: Invalid input for add: input.a must be a number. Fix the arguments and call the tool again.',
    "strict  subtract: failed: Unknown tool: subtract",
    "offered: add"
  ]);
});

// Pins the lines the smallest example's output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./seats-output.ts";

test("the output script prints the answer and what was recalled", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "answer: Seat 14A: a window seat on TP123.",
    "recalled: Ada wants a window seat, never a middle seat."
  ]);
});

// Pins the lines the "Keep an agent in a file" output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./spec-file-output.ts";

test("the spec from the file runs with the app's tool", async () => {
  assert.deepEqual(await main(), [
    "agent: order-support",
    'tool lookup_order ok=true -> {"orderId":"A-1042","status":"shipped","eta":"2 October"}',
    "answer: Order A-1042 has shipped and should arrive on 2 October."
  ]);
});

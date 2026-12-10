// Pins the lines the "Wait for a person" output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./ask-a-person-output.ts";

test("the run waits for the person, and their refusal reaches the model", async () => {
  assert.deepEqual(await main(), [
    'waiting for a person: wire_money {"supplier":"Acme","amountUsd":1200}',
    "  reason: Tool risk is critical; approval threshold is high.",
    "tool wire_money ok=false: Nobody is on duty.",
    "answer: I could not pay Acme: the payment was not approved."
  ]);
});

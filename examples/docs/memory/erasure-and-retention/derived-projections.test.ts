import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./derived-projections.ts";

test("an erased record stops surfacing, with the lexical leg on", async (t) => {
  t.mock.method(console, "log", () => {});
  const { before, after } = await main();
  assert.ok(before.includes("Alice's phone number is +351 912 345 678."));
  assert.deepEqual(after, ["Alice prefers phone calls after 6pm."]);
});

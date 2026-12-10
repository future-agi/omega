// The root's guess fails its executed check twice with the same evidence, so the route is dead and it
// splits into terms; each term passes; the composed total passes the root's check.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./ports.ts";

test("solve, certify, decompose and compose", async () => {
  const result = await main();
  assert.equal(result.verified, true);
  assert.equal(result.output, 9);
  assert.deepEqual(result.events.filter((line) => line.startsWith("certify 2+3+4")).length, 2);
  assert.ok(result.events.includes("decompose 2+3+4 (children=3)"));
  assert.equal(result.events.at(-1), "verified 2+3+4 (by composition)");
});

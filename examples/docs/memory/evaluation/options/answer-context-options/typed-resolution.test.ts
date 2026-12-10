// With the step on (the default), a refusal over two dated, conflicting memories becomes an answer
// that cites both; with it off, the refusal stands.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./typed-resolution.ts";

test("typed resolution before refusal", async (t) => {
  t.mock.method(console, "log", () => {});
  const { withStep, without } = await main();
  assert.match(withStep.answer, /green now/);
  assert.deepEqual(withStep.typedConversion?.citedIds, ["b", "a"]);
  assert.equal(without.answer, "no information available");
  assert.equal(without.typedConversion, undefined);
  assert.equal(withStep.contextK, 2);
  assert.equal(withStep.model, "refuses");
});

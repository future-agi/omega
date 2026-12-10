// x and y tie at 4.2; net45 is in one document and payment in three, so y moves first. z keeps its
// place. With no tie, resolutionOf is never called.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./resolve-rank-ties.ts";

test("resolveRankTies reorders only exact ties, and builds its key only on a tie", async (t) => {
  t.mock.method(console, "log", () => {});
  const { resolved, untied, modelsBuilt } = await main();
  assert.deepEqual(resolved.map((result) => result.id), ["y", "x", "z"]);
  assert.deepEqual(untied.map((result) => result.id), ["x", "z"]);
  assert.equal(modelsBuilt, 1);
});

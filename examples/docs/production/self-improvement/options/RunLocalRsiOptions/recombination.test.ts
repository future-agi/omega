// merge + distance: the most divergent fit pair is crossed, and the child is kept only when it beats
// both parents; with no distance signal the first pair is crossed, and a child that ties is dropped.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runLocalRsi } from "@omega/core";
import { main } from "./recombination.ts";

test("genome distance pairs the two different configs; distance 0 pairs the copies", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'genome distance    kept {"retries":1,"timeoutMs":2000} (more-retries + longer-timeout), best fitness 0.79',
    "distance always 0  no child kept, best fitness 0.4"
  ]);
});

test("merge may return several children; the fittest that beats both parents is kept", async () => {
  const result = await runLocalRsi(
    [
      { id: "a", genome: 1, fitness: 0.1 },
      { id: "b", genome: 2, fitness: 0.2 }
    ],
    {
      rounds: 1,
      vary: () => [],
      evaluate: (genome) => genome / 10,
      merge: (a, b) => [a + b, a * b],
      distance: () => 1
    }
  );
  const [node] = result.lineage.mergeNodes();
  assert.equal(node?.kind, "recombination");
  assert.deepEqual(node?.parents, ["a", "b"]);
  assert.equal(result.best.genome, 3);
});

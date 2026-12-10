// vary + evaluate + margin: a variant replaces its parent only when its held-out fitness beats the
// parent's by more than the margin, so a margin above one step's gain stops the climb.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runLocalRsi } from "@omega/core";
import { main } from "./selection.ts";

test("margin 0 climbs to the best timeout; margin 0.2 keeps the seed", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "margin 0    best 3000 ms, fitness 0.19 -> 0.97, 4 changes adopted",
    "margin 0.2  best 1000 ms, fitness 0.19 -> 0.19, 0 changes adopted"
  ]);
});

test("evaluate is called once per variant, and a lower variant never replaces its parent", async () => {
  const evaluated: number[] = [];
  const result = await runLocalRsi([{ id: "seed", genome: 5, fitness: 0.5 }], {
    rounds: 1,
    vary: () => [4, 6],
    evaluate: (genome) => {
      evaluated.push(genome);
      return genome / 10;
    },
    merge: (a) => a,
    distance: () => 0
  });
  assert.deepEqual(evaluated, [4, 6]);
  assert.equal(result.best.genome, 6);
  assert.equal(result.improvedByRsi, true);
});

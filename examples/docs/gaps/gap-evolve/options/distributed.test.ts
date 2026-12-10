// Options of runDistributedRsi: keyless and model-free; the printed lines pin each option's effect.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./distributed.ts";

export const EXPECTED = [
  "evaluationsPerElite 200  winner_stable    7 epochs, best {\"batch\":32,\"workers\":8}, outcomes 7+7",
  "defaults (5)             winner_stable    3 epochs, best {\"batch\":1,\"workers\":4}, outcomes 3+3",
  "threshold 0.5, evals 5   winner_stable    8 epochs, best {\"batch\":32,\"workers\":8}, outcomes 8+8",
  "islandBudget 1           epochs_exhausted 10 epochs, best {\"batch\":32,\"workers\":6}, outcomes 10+10",
  "stableEpochsToStop 4     winner_stable    9 epochs, best {\"batch\":32,\"workers\":8}, outcomes 9+9",
];

test("thin evidence stops early on a weak tip; enough evidence or a lower threshold finds the best", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(result.length, 5);
});

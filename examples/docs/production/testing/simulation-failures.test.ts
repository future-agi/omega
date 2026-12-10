// Pins what app.simulate does with a malformed scenario: each case is refused before a turn runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./simulation-failures.ts";

test("judge kinds and modes are checked before any turn runs", async () => {
  assert.deepEqual(await main(), [
    "no turns: throws: SimulationScenario requires at least one turn. (model calls: 0)",
    "unknown judge kind: throws: $.turns[0].judges[0].kind is not a supported eval judge. (model calls: 0)",
    'mis-cased sequence mode: throws: $.turns[0].judges[0].params.mode must be one of exact, prefix, subsequence; got "Exact". (model calls: 0)'
  ]);
});

// RuntimeCuriosityOptions: learnabilityBand and minRewardForHint decide which turns get a hint; a
// seeded hypothesis turns proposals into `query` experiments and is revised by the evidence a turn
// names; injectedId sets the experiment ids; the same seed and turns give the same results.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RuntimeCuriosity } from "@omega/core";
import { TURNS, main } from "./curiosity.ts";

test("each option changes which turns get a hint, or what the proposal is", (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(main(), [
    "default:           hint hint hint hint",
    "learnabilityBand:  - - - -",
    "minRewardForHint:  hint - - hint",
    "hypotheses:        query experiment exp-1",
    "belief:            0.431, for status-503, against turn-2"
  ]);
});

test("the same seed and the same turns give the same rewards and proposals", () => {
  const run = () => {
    let next = 0;
    const curiosity = new RuntimeCuriosity({ baseSeed: 7, injectedId: () => `e${(next += 1)}` });
    return TURNS.map((turn) => curiosity.observeTurn(turn));
  };
  assert.deepEqual(run(), run());
});

test("without a hypothesis every proposal is an observe experiment, and the hint says so", () => {
  const result = new RuntimeCuriosity({ baseSeed: 7 }).observeTurn(TURNS[0]!);
  assert.equal(result.proposedExperiment?.kind, "observe");
  assert.match(result.hint!, /^\[CURIOSITY\] .*explore observe toward "fetch_status:\{\}"/);
});

test("maxExperimentsPerTick and injectedClock do not change a tick", () => {
  const plain = new RuntimeCuriosity({ baseSeed: 7, injectedId: () => "e" }).observeTurn(TURNS[0]!);
  const set = new RuntimeCuriosity({ baseSeed: 7, injectedId: () => "e", maxExperimentsPerTick: 0, injectedClock: () => 0 }).observeTurn(TURNS[0]!);
  assert.deepEqual(set, plain);
});

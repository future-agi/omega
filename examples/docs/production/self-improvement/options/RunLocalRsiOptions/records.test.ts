// propagate + idgen + summaryOf: propagate receives only a round's winners over the prior best,
// idgen names every adopted change across rounds, and summaryOf labels the seeds only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runLocalRsi } from "@omega/core";
import { main } from "./records.ts";

test("two improving rounds publish two winners; the lineage records their ids", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "published each round: timeout-v1=1500, timeout-v2=2000",
    "lineage: seed (timeout 1000 ms), timeout-v1, timeout-v2"
  ]);
  assert.equal(result.roundsRun, 3, "round 3 finds nothing better and its one variant converges it");
  assert.equal(result.lineage.get("timeout-v2")?.summary, undefined, "summaryOf labels seeds only");
});

test("the default ids are g1, g2, ...; an id idgen repeats is left out of the lineage", async () => {
  const options = {
    rounds: 3,
    evaluate: (genome: number) => genome,
    vary: ({ genome }: { genome: number }) => [genome + 1],
    merge: (a: number) => a,
    distance: () => 0
  };
  const byDefault = await runLocalRsi([{ id: "seed", genome: 0, fitness: 0 }], options);
  assert.deepEqual(byDefault.lineage.nodes().map((n) => n.id), ["seed", "g1", "g2", "g3"]);
  const repeating = await runLocalRsi([{ id: "seed", genome: 0, fitness: 0 }], { ...options, idgen: () => "same" });
  assert.deepEqual(repeating.lineage.nodes().map((n) => n.id), ["seed", "same"]);
  assert.equal(repeating.best.genome, 3, "the search itself still climbs");
});

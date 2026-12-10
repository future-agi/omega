import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./quickstart.ts";

test("four typed entities, one alias merged, two verified relations, no model", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  const lines = log.mock.calls.map((call) => call.arguments[0] as string);
  assert.equal(lines.length, 7);
  assert.equal(lines[0], "Vega Cluster [proper] -> system by pattern aliases=vc");
  assert.equal(lines[2], 'ETL [proper] -> system by cue "runs"');
  assert.equal(lines[4], "ent:proper:vega cluster --uses--> ent:noun_phrase:nightly etl job (verified)");
  assert.equal(result.stats.resolvedAliases, 1);
  assert.deepEqual(result.stats.passFallbacks, []);
  assert.ok(result.entities.every((entity) => entity.stage === "surface"), "no model stage ran");
});

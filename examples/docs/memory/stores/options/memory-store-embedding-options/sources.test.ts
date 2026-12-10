// vectorSource is asked only about the admitted ids, may decline, and makes describe() advertise
// vectorSearch. The selector is inert until a search opts in, and then its choice wins.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as selector } from "./selector.ts";
import { main as vectorSource } from "./vector-source.ts";

test("the vector source sees only admitted ids; declining falls back to the in-process leg", async () => {
  const result = await vectorSource();
  assert.equal(result.asked.length, 1);
  assert.equal(result.asked[0]!.length, 1, "only the acme record was admitted");
  assert.deepEqual(result.hits, ["Acme hikes in May."]);
  assert.equal(result.advertised, true);
});

test("the selector runs only with answerTimeSelection, and picks from the pool", async () => {
  const result = await selector();
  assert.deepEqual(result.calls, [2], "one call, for the search that opted in");
  assert.equal(result.plain.length, 1);
  assert.equal(result.selected.length, 1);
  assert.notEqual(result.selected[0], result.plain[0], "the selector chose the second-ranked record");
});

// Omitted = auto: the entity law raises entityWeight to 4.5 and the record naming Orion wins.
// "off" and a pinned "focused" keep the composed law; only "off" drops the stamp.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./strategy.ts";

test("strategy picks, pins or switches off the ranking law", async (t) => {
  t.mock.method(console, "log", () => {});
  const runs = await main();
  assert.deepEqual(runs["(omitted)"]!.order, [
    "6.55  Orion hosts the staging database.",
    "4.45  The pager tool decides who is paged for orion alerts."
  ]);
  assert.match(runs["(omitted)"]!.why, /^strategy "entity": selected from entity:quoted name/);
  assert.deepEqual(runs.off!.order, [
    "5.90  The pager tool decides who is paged for orion alerts.",
    "5.10  Orion hosts the staging database."
  ]);
  assert.equal(runs.off!.why, "no strategy stamp");
  assert.deepEqual(runs.focused!.order, runs.off!.order);
  assert.equal(runs.focused!.why, 'strategy "focused": pinned by the caller (auto would have chosen "entity").');
});

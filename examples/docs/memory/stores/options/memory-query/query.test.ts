// Each MemoryQuery field's effect, as the page states it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as asOf } from "./as-of.ts";
import { main as entities } from "./entities.ts";
import { main as filters } from "./filters.ts";
import { main as quarantine } from "./include-quarantined.ts";

test("kinds, tags, limit, scopes and exact mode filter as documented", async () => {
  const result = await filters();
  assert.equal(result.all.length, 3);
  assert.deepEqual(result.procedural, ["Refunds over 500 USD need a manager."]);
  assert.deepEqual(result.finance, ["Refunds over 500 USD need a manager."]);
  assert.equal(result.top1.length, 1);
  assert.deepEqual(result.noScope, []);
  assert.deepEqual(result.exact, ["Refunds go back to the original card."]);
});

test("entities add score to the record that carries them, without filtering", async () => {
  const result = await entities();
  assert.equal(result.plain.length, 2);
  assert.equal(result.grace.length, 2);
  assert.match(result.grace[0]!, /Grace Hopper/);
  const [grace, ada] = result.grace.map((row) => Number(row.split(" ")[0]));
  assert.ok(grace! > ada!);
});

test("asOf replays the superseded fact at an earlier instant", async () => {
  const result = await asOf();
  assert.deepEqual(result.now, ["The office opens at 09:00."]);
  assert.deepEqual(result.march2026, ["The office opens at 08:00."]);
});

test("a quarantined record is listed but only recalled with includeQuarantined", async () => {
  assert.deepEqual(await quarantine(), { recall: 0, review: 1, listed: 1 });
});

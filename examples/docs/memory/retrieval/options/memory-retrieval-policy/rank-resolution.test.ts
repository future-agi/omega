// Every record scores 2.70. Off: the content-hash tie-break (never insertion order). On (the default): "manager"
// is in one record and "refund" in three, so the manager record moves to the front; the rest keep their order.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./rank-resolution.ts";

test("rankResolution breaks exact ties by specificity before the content-hash tie-break", async (t) => {
  t.mock.method(console, "log", () => {});
  const ranked = await main();
  const off = ranked["rankResolution: false"]!;
  const on = ranked["rankResolution: true"]!;
  assert.ok([...off, ...on].every((line) => line.startsWith("2.70  ")));
  assert.match(off[0]!, /Refund emails use the billing template/);
  assert.match(on[0]!, /Escalations go to the duty manager/);
  assert.deepEqual(on.slice(1), off.filter((line) => !/Escalations/.test(line)));
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./score.ts";

test("class, idle time, citations and crowding each move the weight", async (t) => {
  t.mock.method(console, "log", () => {});
  const weights = await main();
  const w = (label: string) => weights[label]!;
  assert.ok(w("taught, never cited") > w("derived, never cited"));
  assert.ok(w("derived, never cited") > w("operational, never cited"));
  assert.equal(Number(w("taught, never cited").toFixed(4)), 0.4472);
  assert.ok(w("taught, cited 3 times, last in July") > 1, "a recent citation restarts the clock and adds a boost");
  assert.ok(w("taught, linked to 40 facts") < w("taught, never cited"), "a hub-linked fact is penalised");
});

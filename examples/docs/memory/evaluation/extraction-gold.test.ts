// scoreExtraction runs an extractor over gold items and reports found, missed and spurious entities
// with micro-averaged precision and recall; the shipped gold set has 14 items.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./extraction-gold.ts";

test("closed-gold extraction scoring", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const report = await main();
  assert.equal(report.extractorId, "surface");
  assert.equal(report.items, 1);
  const [item] = report.perItem;
  assert.equal(item!.entitiesFound.length + item!.entitiesMissed.length, 3, "every gold entity is found or missed");
  assert.equal(report.entities.truePositives, item!.entitiesFound.length);
  assert.equal(report.entities.falsePositives, item!.entitiesSpurious.length);
  assert.equal(log.mock.calls[0]!.arguments[0], "gold set omega-mem-extraction-v1: 14 items");
});

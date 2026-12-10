// Pins the lines the page's output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./memory-model.ts";

test("a record, a block, a link and the operations that recorded them", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  const lines = log.mock.calls.map((call) => String(call.arguments[0]));
  assert.equal(lines[0], "record: [workspace/procedural] Invoices above 50,000 USD need a second signature. importance=0.9");
  assert.equal(lines[1], "block: tone v1; link: about weight=0.7");
  assert.match(lines[2]!, /^acme search: 1 hit, score \d+\.\d\d; no tenant: 0$/);
  assert.equal(lines[3], "operations: record.put, block.create, link.create");
});

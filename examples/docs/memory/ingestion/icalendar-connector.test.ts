import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./icalendar-connector.ts";

test("a custom connector's events become cited records; an event with no SUMMARY is dropped", async () => {
  const { receipt, cited } = await main();
  assert.equal(receipt.connectorId, "icalendar");
  assert.equal(receipt.segmentCount, 1);
  assert.equal(receipt.droppedCount, 1);
  assert.equal(receipt.formatEvidence, "declared");
  assert.deepEqual(cited, { type: "row", ordinal: 1, label: "Kestrel Logistics contract review", key: "UID=9f2c-kestrel-review" });
});

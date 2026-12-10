// The probe records ranked ids at export; the check compares contents in rank order, so it passes
// on a faithful import (new ids) and fails when the destination ranks something else first.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./recall-probes.ts";

test("recallProbes survive a faithful import and catch a destination that ranks differently", async () => {
  const { recallProbes, intoFresh, intoCrowded } = await main();

  assert.equal(recallProbes.length, 1);
  // Keyword stemming (on by default) lets "invoice" match "Invoices", so the probe records both
  // facts, the one that also matches "signature" first.
  assert.equal(recallProbes[0]!.expectedRecordIds.length, 2);
  for (const id of recallProbes[0]!.expectedRecordIds) assert.match(id, /^mem_/);
  const exported = [
    "Invoices above 50000 USD need a second signature.",
    "Invoices are paid on the 15th of each month."
  ];

  assert.equal(intoFresh.ok, true);
  assert.equal(intoFresh.probes[0]!.matched, true);
  assert.deepEqual(intoFresh.probes[0]!.actualContents, exported);

  assert.equal(intoCrowded.ok, false);
  assert.equal(intoCrowded.probes[0]!.matched, false);
  assert.deepEqual(intoCrowded.probes[0]!.expectedContents, exported);
  assert.deepEqual(intoCrowded.probes[0]!.actualContents, [
    "Invoice signature rules: see the finance wiki.",
    ...exported
  ]);
});

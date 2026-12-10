import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./receipt.ts";

test("status is derived from the checks unless given, and the inputs are normalised", async (t) => {
  t.mock.method(console, "log", () => {});
  const { derived, receipt, refused } = await main();
  assert.deepEqual(Object.fromEntries(Object.entries(derived).map(([label, r]) => [label, r.status])), {
    "passed, passed": "passed",
    "passed, warning": "warning",
    "passed, skipped": "oracle_insufficient",
    "warning, failed": "failed"
  });
  assert.match(derived["passed, passed"].id, /^gtr_/, "an id is generated when omitted");
  assert.equal(receipt.id, "gtr-terms-0925");
  assert.equal(receipt.generatedAt, "2026-09-25T09:00:00.000Z");
  assert.equal(receipt.status, "warning", "an explicit status is kept as given");
  assert.equal(receipt.subject.ref, "acme-log#42");
  assert.deepEqual(receipt.evidenceRefs, { pages: ["https://acme.example/terms"] });
  assert.equal(receipt.rollbackRef, "mev_terms_v1");
  assert.deepEqual(receipt.metadata, { run: "nightly-7" });
  assert.equal(refused, "GroundTruthReceipt requires at least one check.");
});

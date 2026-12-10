// exporterId is recorded as given; note is present only when set; now fixes exportedAt; and an
// edit to a sealed manifest field fails verification.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./manifest-fields.ts";

test("manifest fields are recorded and sealed", async () => {
  const { minimal, annotated, editedNote } = await main();

  assert.equal(minimal.exporterId, "billing-store");
  assert.equal("note" in minimal, false, "no note key when note is omitted");
  assert.match(minimal.exportedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, "wall-clock ISO time");
  assert.deepEqual(minimal.recallProbes, []);

  assert.equal(annotated.note, "Quarterly backup before the region move");
  assert.equal(annotated.exportedAt, "2026-09-01T00:00:00.000Z");

  assert.deepEqual(editedNote, ["bundle_hash_mismatch"]);
});

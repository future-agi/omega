// diffPromptVersions and the two serializers.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./diff.ts";

test("the diff lists only what changed in the content; labels are not compared", async () => {
  const { v1, v2, diff, summary, stored } = await main();

  assert.equal(diff.changed, true);
  assert.deepEqual(diff.changes, [
    { path: "$.template", status: "changed", before: "Classify the ticket.", after: "Classify the ticket. Reply with one word." }
  ]);
  assert.deepEqual([diff.from, diff.to], [v1.id, v2.id]);
  assert.equal("template" in summary, false, "the summary leaves the template out");
  assert.deepEqual(Object.keys(summary), ["id", "promptId", "version", "fingerprint", "name", "role", "model", "variables", "tags", "createdAt", "previousVersionId"]);
  assert.equal(stored.template, v2.template);
  assert.equal(stored.label, "2026-09");
});

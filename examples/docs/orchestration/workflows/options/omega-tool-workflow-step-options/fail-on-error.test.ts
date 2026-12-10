// By default the declined charge fails the run. With failOnError false the run continues down the
// edge that tests output.ok, and the charge step's output keeps the error.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./fail-on-error.ts";

test("failOnError false turns a failed tool call into an output to branch on", async () => {
  const { strict, tolerant } = await main();
  assert.equal(strict.status, "failed");
  assert.deepEqual(strict.output, { error: "card declined" });

  assert.equal(tolerant.status, "succeeded");
  assert.deepEqual(tolerant.steps.map((step) => step.nodeId), ["input", "charge", "notify", "final"]);
  const output = tolerant.output as { ok: boolean; error: string };
  assert.equal(output.ok, false);
  assert.equal(output.error, "card declined");
});

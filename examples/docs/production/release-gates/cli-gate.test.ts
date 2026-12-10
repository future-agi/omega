// The release gate transcript: a record with missing evidence is created with exit 0 and refused at
// promotion; the full gate makes it ready, promotion succeeds, and the rollback is a new record.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./cli-gate.ts";

test("exit codes and record statuses along the gate", async () => {
  const { lines, exits, refused, gate } = await main();
  assert.deepEqual(exits, {
    eval: 0,
    "create-partial": 0,
    "promote-partial": 1,
    contract: 0,
    bundle: 0,
    "bundle-check": 0,
    deployment: 0,
    create: 0,
    promote: 0,
    rollback: 0,
    list: 0
  });
  assert.ok(lines.includes("Omega release: review_required"));
  assert.ok(lines.includes("- REQUIRED PENDING deployment: No deployment target is attached."));
  // The refusal is shown in full: the record's status, the contract's readiness, and every reason.
  const refusal = refused.slice(refused.indexOf("Promotion refused: <release id> -> production"));
  assert.deepEqual(refusal.slice(0, 5), [
    "Promotion refused: <release id> -> production",
    "Release status: review_required",
    "Contract readiness: ready (runnable: yes)",
    "Reasons:",
    "- release.not_ready $.gates: Agent release '<release id>' is not ready (review_required)."
  ]);
  assert.ok(refusal.includes("deployment: pending - No deployment target is attached."));
  // Shortened outputs say what they left out.
  assert.ok(refused.includes("(29 more lines: the record header and the optional gates)"));
  // The two parts are the first three commands and the rest.
  assert.deepEqual(refused.filter((line) => line.startsWith("$ ")).length, 3);
  assert.deepEqual([...refused, ...gate], lines);
  assert.ok(lines.includes("Omega release: ready"));
  assert.ok(lines.includes("- REQUIRED PASSED deployment: 1 deployment target ready."));
  assert.ok(lines.includes("Omega release: promoted"));
  assert.ok(lines.includes("Omega release: rolled_back"));
  assert.deepEqual(lines.slice(-5, -1), [
    "<release id> review_required development ticket-summarizer",
    "<release id> ready development ticket-summarizer",
    "<release id> promoted production ticket-summarizer",
    "<release id> rolled_back production ticket-summarizer"
  ]);
});

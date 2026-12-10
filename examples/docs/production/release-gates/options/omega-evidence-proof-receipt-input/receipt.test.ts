// What each OmegaEvidenceProofReceiptInput field becomes, and why a claimed status cannot pass a
// receipt with a failed check.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { OMEGA_EVIDENCE_PROOF_RECEIPT_PROTOCOL, createOmegaEvidenceProofReceipt } from "@omega/core";
import { main } from "./receipt.ts";

test("status is derived from the checks unless given; a given status cannot pass a failed check", () => {
  const { derived, claimed, summaries } = main();
  assert.equal(derived.protocol, OMEGA_EVIDENCE_PROOF_RECEIPT_PROTOCOL);
  assert.equal(derived.status, "failed");
  assert.equal(derived.generatedAt, "2026-09-25T09:00:00.000Z");
  // Repeated references are removed; metrics and metadata are kept as given.
  assert.deepEqual(derived.evidenceRefs, { eval: ["eval-results.json"], latency: ["p95.json"] });
  assert.deepEqual([derived.metrics, derived.metadata], [{ latencyP95Ms: 3100 }, { pipeline: "release" }]);
  // The claimed status is written as given, and the summary still does not pass it.
  assert.equal(claimed.status, "passed");
  assert.deepEqual(summaries.map((summary) => [summary?.passed, summary?.failedChecks]), [[false, 1], [false, 1]]);
});

test("omega proof validate --require-passed exits 1 for the claimed receipt", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-proof-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "claimed.receipt.json");
  writeFileSync(path, JSON.stringify(main().claimed));
  const cli = join(process.cwd(), "packages/cli/dist/index.js");
  const env = { ...process.env, HOME: dir, OMEGA_NO_UPDATE_CHECK: "1", NODE_NO_WARNINGS: "1" };
  const run = spawnSync(process.execPath, [cli, "proof", "validate", path, "--require-passed"], { encoding: "utf8", env });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /^Proof receipt passed: /);
  assert.match(run.stdout, /Proof receipt did not satisfy --require-passed\./);
});

test("the required fields are checked when the receipt is built", () => {
  const base = main().derived;
  assert.throws(() => createOmegaEvidenceProofReceipt({ ...base, checks: [] }), /requires at least one check/);
  assert.throws(() => createOmegaEvidenceProofReceipt({ ...base, surface: " " }), /Omega proof receipt requires surface\./);
  assert.throws(
    () => createOmegaEvidenceProofReceipt({ ...base, subject: { kind: "agent", id: "" } }),
    /Omega proof receipt requires subject\.id\./
  );
  // With no generatedAt, the receipt is stamped with the current time.
  const { generatedAt: _omit, ...undated } = base;
  assert.ok(Date.parse(createOmegaEvidenceProofReceipt(undated).generatedAt) > Date.parse("2026-01-01"));
});

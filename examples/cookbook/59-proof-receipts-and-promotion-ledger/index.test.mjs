// Keyless test for cookbook 59. Run: node --test examples/cookbook/59-proof-receipts-and-promotion-ledger/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createOmegaEvidenceProofReceipt, createPromotionLedger, decidePromotion } from "@omega/core";
import { tempDir } from "../_shared/fixtures.mjs";
import {
  ATTEMPTS,
  CHANGELOG_RULE,
  CONTRACT,
  RELEASE,
  ciProofReceipt,
  fileProofReceipt,
  omega,
  reasonCodes,
  recordAll,
  runReleaseGate
} from "./index.mjs";

delete process.env.OMEGA_LIVE_VERTEX;

const gate = runReleaseGate(tempDir("omega-cookbook-59-test-"));

test("omega proof validate --require-passed exits 0 for the passing receipt and 1 for the failed check", () => {
  assert.equal(gate.fast.validate.exit, 0, gate.fast.validate.stderr);
  const fast = JSON.parse(gate.fast.validate.stdout);
  assert.equal(fast.ok, true);
  assert.equal(fast.summary.status, "passed");
  assert.equal(fast.summary.checks, 2);

  assert.equal(gate.slow.validate.exit, 1);
  const slow = JSON.parse(gate.slow.validate.stdout);
  assert.equal(slow.validation.ok, true, "the receipt is well-formed; it failed the --require-passed bar");
  assert.equal(slow.summary.status, "failed");
  assert.equal(slow.summary.failedChecks, 1);
  assert.equal(slow.ok, false);
  assert.equal(gate.slow.save, undefined, "a receipt that failed validation is never filed");
});

test("the passing receipt is filed once, under a content-derived id, and can be read back", () => {
  assert.match(gate.fast.recordId, /^opr-[0-9a-f]{16}$/);
  const store = JSON.parse(readFileSync(gate.fast.store, "utf8"));
  assert.equal(store.records.length, 1);
  const [record] = store.records;
  assert.equal(record.id, gate.fast.recordId);
  assert.equal(record.passed, true);
  assert.equal(record.source, "ci");
  assert.ok(record.tags.includes("release"));
  assert.deepEqual(record.receipt.metrics, { latencyP95Ms: 1450 });

  const get = omega(["proof", "get", gate.fast.recordId, "--store", gate.fast.store, "--json"]);
  assert.equal(get.exit, 0, get.stderr);
  assert.equal(JSON.parse(get.stdout).record.receipt.surface, "support-bot-release-gate");

  // Saving the same receipt again is idempotent: same id, still one record.
  const again = fileProofReceipt(gate.dir, "fast", ciProofReceipt({ latencyP95Ms: 1450 }));
  assert.equal(again.recordId, gate.fast.recordId);
  assert.equal(JSON.parse(readFileSync(gate.fast.store, "utf8")).records.length, 1);
});

test("the kernel promotes only the independent, strong, passing evidence and says why it refuses the rest", () => {
  const verdicts = Object.fromEntries(gate.decisions.map(({ attempt, decision }) => [attempt.name, [decision.decision, reasonCodes(decision)]]));
  assert.deepEqual(verdicts, {
    "independent CI verifier": ["promote", []],
    "self-graded": ["reject", ["self_authored_grader"]],
    "LLM judge only": ["reject", ["weak_only_verification"]],
    "canary failed": ["reject", ["failed_receipt"]],
    "no evidence": ["needs_human", ["no_receipt"]]
  });
  // The promote carries its evidence: the verifier receipt and the proof-store record id.
  assert.deepEqual(gate.promoted.groundTruthReceipts.map((receipt) => receipt.id), ["gtr-ci"]);
  assert.deepEqual(gate.promoted.proofReceiptRefs, [gate.fast.recordId]);
  // Every rule reported a status, the custom rule included, and it ran after the 15 built-ins.
  const rules = gate.promoted.metadata.promotionPolicy.rules;
  assert.equal(rules.length, 16);
  assert.deepEqual(rules.at(-1), { ruleId: "changelog-present", code: "missing_changelog", status: "pass", message: "changelog present" });
});

test("a custom rule can only add a constraint: it blocks a release without a changelog, and cannot replace a built-in", () => {
  const blocked = decideFor({ ...RELEASE, metadata: {} });
  assert.equal(blocked.decision, "needs_human");
  assert.deepEqual(reasonCodes(blocked), ["missing_changelog"]);

  assert.throws(
    () => decideFor(RELEASE, [{ ...CHANGELOG_RULE, id: "no-failed-receipt" }]),
    (error) => error.code === "duplicate_rule_id"
  );
});

test("the ledger chains every decision, refusals and the rollback included, across a reload", () => {
  const file = join(tempDir("omega-cookbook-59-ledger-"), "promotions.jsonl");
  const decisions = gate.decisions.map(({ decision }) => decision);
  const ledger = recordAll(file, decisions, { rollback: gate.promoted });
  const entries = ledger.list();
  assert.equal(entries.length, 6);
  assert.deepEqual(entries.map((entry) => entry.seq), [0, 1, 2, 3, 4, 5]);
  assert.equal(entries[0].prevHash, "genesis");
  for (let i = 1; i < entries.length; i += 1) assert.equal(entries[i].prevHash, entries[i - 1].hash);
  assert.deepEqual(entries.map((entry) => entry.decision.decision), ["promote", "reject", "reject", "reject", "needs_human", "reject"]);

  const rollback = entries.at(-1).decision;
  assert.equal(rollback.rollbackRef, gate.promoted.id);
  assert.deepEqual(rollback.metadata.rollback, { rolledBackDecisionId: gate.promoted.id, actor: "oncall", reason: "canary error rate doubled" });

  assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 6);
  assert.deepEqual(createPromotionLedger(() => "2026-09-24T11:00:00.000Z", { filePath: file }).verifyChain(), { valid: true, checkedEntries: 6, legacyPrefix: 0 });
  assert.deepEqual(gate.verified, { valid: true, checkedEntries: 6, legacyPrefix: 0 });
});

test("verification catches an edited entry after a reload and from the live instance, but never a dropped tail", () => {
  const broken = { valid: false, checkedEntries: 1, legacyPrefix: 0, brokenAtSeq: 1, reason: "content_hash_mismatch" };
  assert.deepEqual(gate.tamper.editedInPlace, broken);
  // verifyChain() re-reads the file, so the instance that wrote it sees the edit too (fix W-039).
  assert.deepEqual(gate.tamper.liveInstanceAfterEdit, broken);
  // The documented limit, pinned so the page changes if the code does: a dropped tail still verifies.
  assert.deepEqual(gate.tamper.newestEntryDropped, { valid: true, checkedEntries: 5, legacyPrefix: 0 });
});

test("an edited receipt inside the proof store makes omega proof list refuse the store", () => {
  const dir = tempDir("omega-cookbook-59-store-");
  const filed = fileProofReceipt(dir, "fast", ciProofReceipt({ latencyP95Ms: 1450 }));
  const store = JSON.parse(readFileSync(filed.store, "utf8"));
  store.records[0].receipt.metrics.latencyP95Ms = 900;
  writeFileSync(filed.store, JSON.stringify(store));
  const list = omega(["proof", "list", "--store", filed.store]);
  assert.equal(list.exit, 1);
  assert.match(list.stderr, /fingerprint mismatch for opr-/);
});

test("--require-passed refuses a receipt that declares passed over a failed check (W-003)", () => {
  const dir = tempDir("omega-cookbook-59-declared-");
  const declared = createOmegaEvidenceProofReceipt({
    status: "passed",
    generatedAt: "2026-09-24T10:00:00.000Z",
    surface: "support-bot-release-gate",
    subject: { kind: "agent", id: "support-bot" },
    checks: [{ id: "latency-p95", status: "failed", assertions: ["p95 latency 3100 ms against a 2000 ms budget"] }]
  });
  const file = join(dir, "declared.receipt.json");
  writeFileSync(file, JSON.stringify(declared));
  const validate = omega(["proof", "validate", file, "--require-passed"]);
  assert.equal(validate.exit, 1);
  // The declared status is kept as written, and the summary shows the failed check next to it.
  assert.match(validate.stdout, /status=passed .*failed=1/);
  assert.match(validate.stdout, /^Proof receipt did not satisfy --require-passed\.$/m);
  // The receipt is still well-formed: only the pass requirement fails.
  const asJson = omega(["proof", "validate", file, "--require-passed", "--json"]);
  assert.equal(asJson.exit, 1);
  const report = JSON.parse(asJson.stdout);
  assert.deepEqual([report.validation.ok, report.summary.status, report.summary.passed, report.summary.failedChecks, report.ok], [true, "passed", false, 1, false]);
});

test("node examples/cookbook/59-proof-receipts-and-promotion-ledger/index.mjs prints the gate, the verdicts and the tamper results", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8", timeout: 90_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^receipt p95 1450 ms: omega proof validate --require-passed -> exit 0$/m);
  assert.match(run.stdout, /^receipt p95 3100 ms: omega proof validate --require-passed -> exit 1 \(status failed, 1 failed check\)$/m);
  assert.match(run.stdout, /^saved opr-[0-9a-f]{16}; omega proof list --passed true -> 1 record$/m);
  assert.match(run.stdout, /^self-graded +-> reject \(self_authored_grader\)$/m);
  assert.match(run.stdout, /^rollback of the promote +-> reject, rollbackRef = the promote's id$/m);
  assert.match(run.stdout, /^tamper editedInPlace, reloaded: +content_hash_mismatch at seq 1$/m);
  assert.match(run.stdout, /^tamper editedInPlace, live instance: +content_hash_mismatch at seq 1$/m);
  assert.match(run.stdout, /^tamper newestEntryDropped, reloaded: +valid$/m);
});

// The independent CI verifier's evidence, for a subject and rule set of the test's choosing.
function decideFor(subject, customRules = [CHANGELOG_RULE]) {
  return decidePromotion({ subject, producer: { id: "dev-alice" }, receipts: ATTEMPTS[0].receipts, contract: CONTRACT, customRules });
}

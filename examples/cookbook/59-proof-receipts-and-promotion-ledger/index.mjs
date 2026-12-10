/**
 * Cookbook 59: proof receipts and a promotion ledger. A release gate that keeps its evidence.
 *
 * A new version of a support bot wants to go live. CI writes what it checked into a portable proof
 * receipt, and `omega proof` validates it and files it in a store. Then the promotion kernel decides,
 * from verifier receipts, whether the release may be promoted. It refuses self-graded evidence,
 * evidence below the trust tier the contract demands, a failed check, and no evidence at all. Every
 * decision, the refusals and a later rollback included, goes into an append-only, hash-chained
 * ledger on disk. The recipe then edits and truncates copies of that ledger to show which tampering
 * verification catches and which it cannot.
 *
 * No model is involved, so there is no live mode.
 *
 *     node examples/cookbook/59-proof-receipts-and-promotion-ledger/index.mjs
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createGroundTruthContract,
  createGroundTruthReceipt,
  createOmegaEvidenceProofReceipt,
  createPromotionLedger,
  decidePromotion,
  decideRollback
} from "@omega/core";
import { isMain, tempDir } from "../_shared/fixtures.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const OMEGA_BIN = join(HERE, "../../../packages/cli/dist/index.js");
const CHECKED_AT = "2026-09-24T10:00:00.000Z";

// 1. CI's evidence as a portable proof receipt. Each check says what was asserted; the receipt's
//    status is derived from the checks (any failed check makes the receipt failed).
export function ciProofReceipt({ latencyP95Ms }) {
  return createOmegaEvidenceProofReceipt({
    surface: "support-bot-release-gate",
    subject: { kind: "agent", id: "support-bot", ref: "2.1.0" },
    generatedAt: CHECKED_AT,
    checks: [
      { id: "eval-suite", status: "passed", assertions: ["omega eval: 12/12 cases passed"] },
      {
        id: "latency-p95",
        status: latencyP95Ms <= 2000 ? "passed" : "failed",
        assertions: [`p95 latency ${latencyP95Ms} ms against a 2000 ms budget`]
      }
    ],
    evidenceRefs: { eval: ["eval-results.json"] },
    metrics: { latencyP95Ms }
  });
}

// 2. The CLI side of the gate: validate the receipt (the exit code is what CI branches on), then
//    file it in a proof store so later steps can cite it by record id.
export function omega(args, { cwd } = {}) {
  const env = { ...process.env, HOME: cliHome(), OMEGA_NO_UPDATE_CHECK: "1" };
  for (const name of ["GOOGLE_APPLICATION_CREDENTIALS", "OMEGA_VERTEX_SA", "OMEGA_VERTEX_CREDS", "OMEGA_TRACE_FILE", "OTEL_EXPORTER_OTLP_ENDPOINT"]) delete env[name];
  const run = spawnSync(process.execPath, [OMEGA_BIN, ...args], { cwd, env, encoding: "utf8", timeout: 60_000 });
  return { exit: run.status, stdout: run.stdout, stderr: run.stderr };
}

export function fileProofReceipt(dir, name, receipt) {
  const receiptPath = join(dir, `${name}.receipt.json`);
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  const validate = omega(["proof", "validate", receiptPath, "--require-passed", "--json"]);
  if (validate.exit !== 0) return { receiptPath, validate };
  const store = join(dir, "proofs.json");
  const save = omega(["proof", "save", receiptPath, "--store", store, "--source", "ci", "--tag", "release", "--json"]);
  return { receiptPath, validate, save, store, recordId: JSON.parse(save.stdout).record.id };
}

// 3. The promotion kernel. The contract says what counts as evidence for a release: a verifier that
//    executes the checks (or a model judge) at trust tier "strong". Verifiers write ground-truth
//    receipts; decidePromotion runs the 15 built-in rules plus any add-only custom rule, then mints
//    a decision.
export const RELEASE = { kind: "release", id: "support-bot@2.1.0", metadata: { changelog: "Adds refund lookups." } };
export const CONTRACT = createGroundTruthContract({
  id: "release-contract",
  subjectKind: "release",
  requiredTrustTier: "strong",
  allowedOracleKinds: ["execution", "model_judge"]
});

export function verifierReceipt({ id, verifier, kind = "execution", tier = "strong", status = "passed" }) {
  return createGroundTruthReceipt({
    id,
    generatedAt: CHECKED_AT,
    subject: RELEASE,
    verifier: { id: verifier, kind, trustTier: tier, independent: true },
    checks: [{ id: `${verifier}-check`, status, assertions: [`${verifier} re-ran the release checks`] }]
  });
}

export const CHANGELOG_RULE = {
  id: "changelog-present",
  code: "missing_changelog",
  description: "A release must say what changed.",
  evaluate: (ctx) =>
    typeof ctx.subject.metadata?.changelog === "string"
      ? { status: "pass", message: "changelog present" }
      : { status: "fail", severity: "needs_human", message: "Release has no changelog." }
};

export const ATTEMPTS = [
  { name: "independent CI verifier", producer: "dev-alice", receipts: [verifierReceipt({ id: "gtr-ci", verifier: "ci-runner" })] },
  { name: "self-graded", producer: "dev-alice", receipts: [verifierReceipt({ id: "gtr-self", verifier: "dev-alice" })] },
  {
    name: "LLM judge only",
    producer: "dev-alice",
    receipts: [verifierReceipt({ id: "gtr-judge", verifier: "judge-model", kind: "model_judge", tier: "weak" })]
  },
  {
    name: "canary failed",
    producer: "dev-alice",
    receipts: [verifierReceipt({ id: "gtr-ci-2", verifier: "ci-runner" }), verifierReceipt({ id: "gtr-canary", verifier: "canary", status: "failed" })]
  },
  { name: "no evidence", producer: "dev-alice", receipts: [] }
];

export function decide(attempt, { proofReceiptRefs = [] } = {}) {
  return decidePromotion({
    subject: RELEASE,
    producer: { id: attempt.producer },
    receipts: attempt.receipts,
    contract: CONTRACT,
    customRules: [CHANGELOG_RULE],
    proofReceiptRefs,
    now: () => "2026-09-24T10:05:00.000Z"
  });
}

export const reasonCodes = (decision) => decision.metadata.promotionPolicy.reasonCodes;

// 4. The ledger: every decision, refusals included, appended to a JSONL file as a hash-chained entry.
//    A rollback is a new superseding decision that points at the promote it reverses.
export function recordAll(ledgerFile, decisions, { rollback } = {}) {
  let tick = 0;
  const clock = () => new Date(Date.UTC(2026, 8, 24, 10, 10, tick++)).toISOString();
  const ledger = createPromotionLedger(clock, { filePath: ledgerFile });
  for (const decision of decisions) ledger.record(decision);
  if (rollback !== undefined) {
    ledger.record(decideRollback({ subject: RELEASE, rolledBackDecisionId: rollback.id, reason: "canary error rate doubled", actor: "oncall" }));
  }
  return ledger;
}

// 5. Tampering. verifyChain() re-reads the ledger file on every call, so the instance that wrote it
//    and a fresh one both check the file. Edit one decision in place, and separately drop the newest line.
export function tamperChecks(ledgerFile, liveLedger) {
  const lines = readFileSync(ledgerFile, "utf8").trim().split("\n");
  const edited = JSON.parse(lines[1]);
  edited.decision = { ...edited.decision, decision: "promote" };
  const copies = {
    editedInPlace: lines.map((line, index) => (index === 1 ? JSON.stringify(edited) : line)),
    newestEntryDropped: lines.slice(0, -1)
  };
  const results = {};
  for (const [name, copy] of Object.entries(copies)) {
    const file = join(dirname(ledgerFile), `${name}.jsonl`);
    writeFileSync(file, `${copy.join("\n")}\n`);
    results[name] = createPromotionLedger(() => CHECKED_AT, { filePath: file }).verifyChain();
  }
  writeFileSync(ledgerFile, `${copies.editedInPlace.join("\n")}\n`);
  results.liveInstanceAfterEdit = liveLedger.verifyChain();
  return results;
}

let home;
function cliHome() {
  home ??= tempDir("omega-cookbook-59-home-");
  return home;
}

export function runReleaseGate(dir = tempDir("omega-cookbook-59-")) {
  mkdirSync(dir, { recursive: true });
  const fast = fileProofReceipt(dir, "fast", ciProofReceipt({ latencyP95Ms: 1450 }));
  const slow = fileProofReceipt(dir, "slow", ciProofReceipt({ latencyP95Ms: 3100 }));
  const decisions = ATTEMPTS.map((attempt) => ({ attempt, decision: decide(attempt, { proofReceiptRefs: [fast.recordId] }) }));
  const promoted = decisions.find(({ decision }) => decision.decision === "promote").decision;
  const ledgerFile = join(dir, "promotions.jsonl");
  const ledger = recordAll(ledgerFile, decisions.map(({ decision }) => decision), { rollback: promoted });
  const verified = ledger.verifyChain();
  const entries = ledger.list();
  const tamper = tamperChecks(ledgerFile, ledger);
  return { dir, fast, slow, decisions, promoted, ledgerFile, entries, verified, tamper };
}

if (isMain(import.meta.url)) {
  const gate = runReleaseGate();
  const failedCheck = JSON.parse(gate.slow.validate.stdout).summary;
  console.log(`receipt p95 1450 ms: omega proof validate --require-passed -> exit ${gate.fast.validate.exit}`);
  console.log(`receipt p95 3100 ms: omega proof validate --require-passed -> exit ${gate.slow.validate.exit} (status ${failedCheck.status}, ${failedCheck.failedChecks} failed check)`);
  const listed = JSON.parse(omega(["proof", "list", "--store", gate.fast.store, "--passed", "true", "--json"]).stdout).records;
  console.log(`saved ${gate.fast.recordId}; omega proof list --passed true -> ${listed.length} record`);
  for (const { attempt, decision } of gate.decisions) {
    const codes = reasonCodes(decision);
    console.log(`${attempt.name.padEnd(24)} -> ${decision.decision}${codes.length > 0 ? ` (${codes.join(", ")})` : ""}`);
  }
  const rollback = gate.entries.at(-1).decision;
  console.log(`${"rollback of the promote".padEnd(24)} -> ${rollback.decision}, rollbackRef ${rollback.rollbackRef === gate.promoted.id ? "= the promote's id" : "MISSING"}`);
  console.log(`ledger: ${gate.entries.length} entries, verifyChain ${JSON.stringify(gate.verified)}`);
  const describe = (result) => (result.valid ? "valid" : `${result.reason} at seq ${result.brokenAtSeq}`);
  console.log(`tamper editedInPlace, reloaded:       ${describe(gate.tamper.editedInPlace)}`);
  console.log(`tamper editedInPlace, live instance:  ${describe(gate.tamper.liveInstanceAfterEdit)}`);
  console.log(`tamper newestEntryDropped, reloaded:  ${describe(gate.tamper.newestEntryDropped)}`);
}

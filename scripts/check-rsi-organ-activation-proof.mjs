import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CORE_TASK_CELL_RUNTIME_ORGANS,
  activationRowsForCatalog,
  parseJsonlText,
  proveOrganActivations,
} from "../rsi/components/organ-activation-proof.mjs";
import { societyOrganCatalog } from "../rsi/components/organ-catalog.mjs";
import { csvEscape } from "../rsi/components/proof-csv.mjs";
import { resolveRsiProofLayout } from "../rsi/runtime/proof-layout.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const proofLayout = resolveRsiProofLayout({ repositoryRoot: repo });
const auditPath = proofLayout.runtime("omega-org.audit.jsonl");
const ledgerPath = proofLayout.runtime("omega-org.ledger.jsonl");
const meshPath = proofLayout.runtime("omega-org.mesh.json");
const contextPath = proofLayout.brain("context-events.jsonl");
const mutationPath = proofLayout.brain("society-mutation-queue.jsonl");
const mutationActuationPath = proofLayout.brain("society-mutation-actuations.jsonl");
const sourceEditPatternPath = proofLayout.brain("source-edit-patterns.jsonl");
const sourceLineagePath = proofLayout.brain("source-lineage.jsonl");
const ctxSourceLineagePath = proofLayout.context("rsi-git/ledgers/source-lineage.jsonl");
const promotionDecisionPath = proofLayout.context("rsi-git/ledgers/promotion-decisions.jsonl");
const fitnessCanaryVerdictPath = proofLayout.context("rsi-git/fitness-canary-verdicts.jsonl");
const matrixStatePath = proofLayout.brain("matrix-state.json");
const forgedToolsPath = proofLayout.brain("forged-org-tools.json");
const specialistsPath = proofLayout.brain("specialists.json");
const outputPath = proofLayout.csv("ORGAN_ACTIVATION_PROOF.csv");

const limit = Math.max(1, Math.floor(Number(process.env.OMEGA_ACTIVATION_PROOF_JSONL_LIMIT || 25000)));

function readText(path) {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function readJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

function renderCsv(rows) {
  const headers = ["organ_id", "layer", "activation_status", "signal", "evidence", "latest_ts", "task_key"];
  return [
    headers.map(csvEscape).join(","),
    ...rows.map((row) => headers.map((header) => csvEscape(row[header])).join(",")),
  ].join("\n") + "\n";
}

function writeCsv(path, body) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

const audit = parseJsonlText(readText(auditPath), { limit });
const ledger = parseJsonlText(readText(ledgerPath), { limit });
const context = parseJsonlText(readText(contextPath), { limit });
const mutation = parseJsonlText(readText(mutationPath), { limit });
const mutationActuation = parseJsonlText(readText(mutationActuationPath), { limit });
const sourceEditPatterns = parseJsonlText(readText(sourceEditPatternPath), { limit });
const sourceLineage = parseJsonlText(readText(sourceLineagePath) + "\n" + readText(ctxSourceLineagePath), { limit });
const promotionDecisions = parseJsonlText(readText(promotionDecisionPath), { limit });
const fitnessCanaryVerdicts = parseJsonlText(readText(fitnessCanaryVerdictPath), { limit });
const proof = proveOrganActivations({
  auditRows: audit.rows,
  ledgerRows: ledger.rows,
  contextRows: context.rows,
  mutationRows: mutation.rows,
  mutationActuationRows: mutationActuation.rows,
  sourceEditPatternRows: sourceEditPatterns.rows,
  sourceLineageRows: sourceLineage.rows,
  promotionDecisionRows: promotionDecisions.rows,
  fitnessCanaryRows: fitnessCanaryVerdicts.rows,
  matrixState: readJson(matrixStatePath, null),
  meshDoc: readJson(meshPath, null),
  forgedTools: readJson(forgedToolsPath, []),
  specialists: readJson(specialistsPath, []),
});
const catalogRows = activationRowsForCatalog(societyOrganCatalog(), proof);
const expectedCsv = renderCsv(catalogRows);
const writeRequested = process.argv.includes("--write");
const strictRuntime = process.argv.includes("--strict-runtime");

if (writeRequested) {
  writeCsv(outputPath, expectedCsv);
}

const active = catalogRows.filter((row) => row.activation_status === "RUNTIME_ACTIVE");
const inactive = catalogRows.filter((row) => row.activation_status !== "RUNTIME_ACTIVE");
const missingCore = CORE_TASK_CELL_RUNTIME_ORGANS.filter((id) =>
  !active.some((row) => row.organ_id === id)
);
const invalid = audit.invalid + ledger.invalid + context.invalid + mutation.invalid + mutationActuation.invalid + sourceEditPatterns.invalid + sourceLineage.invalid + promotionDecisions.invalid + fitnessCanaryVerdicts.invalid;
const notes = [];
const failures = [];
const runtimeGaps = [];

if (!writeRequested && existsSync(outputPath) && readText(outputPath) !== expectedCsv) {
  failures.push("activation proof is stale; regenerate with --write");
}
if (missingCore.length) runtimeGaps.push("missing core task-cell runtime activation: " + missingCore.join(", "));
if (!active.some((row) => row.organ_id === "task-cell-scheduler" && /cell-committee/.test(row.signal))) {
  runtimeGaps.push("task-cell-scheduler lacks cell-committee runtime proof");
}
if (!active.some((row) => row.organ_id === "task-cell-role-evidence" && /role-evidence/.test(row.signal))) {
  runtimeGaps.push("task-cell-role-evidence lacks audit/mesh runtime proof");
}
if (!active.some((row) => row.organ_id === "honest-scoreboard" && /fresh/.test(row.signal))) {
  runtimeGaps.push("honest-scoreboard lacks fresh non-recalled oracle proof");
}
if (invalid) failures.push("invalid runtime evidence rows=" + invalid);
if (writeRequested) notes.push("wrote " + outputPath.replace(repo + "/", ""));

console.log("[rsi-organ-activation-proof] organs=" + catalogRows.length +
  " runtimeActive=" + active.length +
  " inactive=" + inactive.length +
  " core=" + (CORE_TASK_CELL_RUNTIME_ORGANS.length - missingCore.length) + "/" + CORE_TASK_CELL_RUNTIME_ORGANS.length +
  " failures=" + failures.length);
console.log("  inputs audit=" + proof.counts.auditRows +
  " ledger=" + proof.counts.ledgerRows +
  " context=" + proof.counts.contextRows +
  " mutation=" + proof.counts.mutationRows +
  " mutationActuation=" + proof.counts.mutationActuationRows +
  " sourcePatterns=" + proof.counts.sourceEditPatternRows +
  " sourceLineage=" + proof.counts.sourceLineageRows +
  " promotionDecisions=" + proof.counts.promotionDecisionRows +
  " fitnessCanary=" + proof.counts.fitnessCanaryRows +
  " matrixState=" + proof.counts.matrixState +
  " meshMessages=" + proof.counts.meshMessages +
  " forgedTools=" + proof.counts.forgedTools +
  " specialists=" + proof.counts.specialists);
for (const row of active.slice(0, 24)) {
  console.log("  active " + row.organ_id + " via " + row.signal + (row.task_key ? " [" + row.task_key + "]" : ""));
}
if (active.length > 24) console.log("  active ... +" + (active.length - 24) + " more");
for (const note of notes) console.log("  ok " + note);
if (inactive.length) console.log("  runtime gaps tracked: " + inactive.map((row) => row.organ_id).join(", "));
for (const gap of runtimeGaps) console.log("  gap " + gap);
for (const failure of failures) console.log("  FAIL " + failure);
process.exitCode = failures.length || (strictRuntime && (runtimeGaps.length || inactive.length)) ? 1 : 0;

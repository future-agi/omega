#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { societyOrganCatalog } from "../rsi/components/organ-catalog.mjs";
import { csvEscape } from "../rsi/components/proof-csv.mjs";
import { resolveRsiProofLayout } from "../rsi/runtime/proof-layout.mjs";

const COLUMNS = [
  "component_id",
  "layer",
  "owner_requirement",
  "implementation_files",
  "wiring_check",
  "latest_proof_status",
  "proof_evidence",
  "runtime_or_test_command",
  "gap_or_risk",
  "tb2_swe_probe",
];

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const proofLayout = resolveRsiProofLayout({ repositoryRoot: repo });
const matrixPath = proofLayout.csv("COMPONENT_PROOF_MATRIX.csv");
const indexPath = resolve(repo, "rsi/index.mjs");
const shouldWrite = process.argv.includes("--write");

function componentPath(organ) {
  return organ.component.startsWith("runtime/")
    ? "rsi/" + organ.component
    : "rsi/components/" + organ.component;
}

function exportSpec(organ) {
  return organ.component.startsWith("runtime/")
    ? "./" + organ.component
    : "./components/" + organ.component;
}

function hasSelftest(source) {
  return /process\.argv/.test(source) && /--selftest|selftest|self-test/i.test(source);
}

function rowsToCsv(rows) {
  return [
    COLUMNS.map(csvEscape).join(","),
    ...rows.map((row) => COLUMNS.map((column) => csvEscape(row[column])).join(",")),
  ].join("\n") + "\n";
}

const indexText = existsSync(indexPath) ? readFileSync(indexPath, "utf8") : "";
const organs = societyOrganCatalog();
const failures = [];
const directTestGaps = [];
const rows = organs.map((organ) => {
  const relativePath = componentPath(organ);
  const fullPath = resolve(repo, relativePath);
  const sourceExists = existsSync(fullPath);
  const source = sourceExists ? readFileSync(fullPath, "utf8") : "";
  const exported = indexText.includes(exportSpec(organ));
  const selftest = hasSelftest(source);

  if (!sourceExists) failures.push(organ.id + ": missing " + relativePath);
  if (!exported) failures.push(organ.id + ": missing public export " + exportSpec(organ));
  if (!selftest) directTestGaps.push(organ.id + ": direct selftest entrypoint is absent");

  const sourceReady = sourceExists && exported;
  return {
    component_id: organ.id,
    layer: organ.layer,
    owner_requirement: organ.purpose,
    implementation_files: relativePath,
    wiring_check: sourceReady
      ? "Component source exists and rsi/index.mjs exports " + exportSpec(organ)
      : "Component source or public export is missing",
    latest_proof_status: sourceReady
      ? "COMPONENT_ONLY_WITH_GAP"
      : "FAIL_SOURCE_WIRING",
    proof_evidence: selftest
      ? "Portable source, public export, and an explicit selftest entrypoint are present."
      : "Portable source and public export are present; only syntax checking is available directly.",
    runtime_or_test_command: selftest
      ? "node " + relativePath + " --selftest"
      : "node --check " + relativePath,
    gap_or_risk: selftest
      ? "Live activation and external utility evidence are not asserted by this source-only check."
      : "A direct selftest plus live activation and external utility evidence remain pending.",
    tb2_swe_probe: "No TB2 or SWE benchmark result is claimed by this source inventory.",
  };
});

if (!existsSync(indexPath)) failures.push("missing rsi/index.mjs");
if (new Set(rows.map((row) => row.component_id)).size !== rows.length) {
  failures.push("duplicate component_id in organ catalog");
}
if (shouldWrite) {
  mkdirSync(dirname(matrixPath), { recursive: true });
  writeFileSync(matrixPath, rowsToCsv(rows));
}

const verdict = failures.length ? "FAIL" : "PASS_WITH_RUNTIME_GAPS";
console.log("[rsi-component-proof-matrix] verdict=" + verdict + " rows=" + rows.length + " runtimeGaps=" + rows.length + " directTestGaps=" + directTestGaps.length + " failures=" + failures.length);
if (shouldWrite) console.log("  wrote " + matrixPath.replace(repo + "/", ""));
for (const gap of directTestGaps) console.log("  gap " + gap);
for (const failure of failures) console.error("  FAIL " + failure);
process.exitCode = failures.length ? 1 : 0;

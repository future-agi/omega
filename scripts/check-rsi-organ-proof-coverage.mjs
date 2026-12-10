import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  disconnectedOrganIds,
  organCatalogEdges,
  societyOrganCatalog,
} from "../rsi/components/organ-catalog.mjs";
import { csvEscape } from "../rsi/components/proof-csv.mjs";
import { resolveRsiProofLayout } from "../rsi/runtime/proof-layout.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const proofLayout = resolveRsiProofLayout({ repositoryRoot: repo });
const coveragePath = proofLayout.csv("ORGAN_PROOF_COVERAGE.csv");
const matrixPath = proofLayout.csv("COMPONENT_PROOF_MATRIX.csv");
const indexPath = resolve(repo, "rsi/index.mjs");
const shouldWrite = process.argv.includes("--write");
const strictRuntime = process.argv.includes("--strict-runtime");

const requiredColumns = [
  "organ_id",
  "layer",
  "component_path",
  "public_export",
  "selftest_entrypoint",
  "proof_matrix_row",
  "coverage_status",
  "gap_or_next_probe",
];

const statusAllow = new Set([
  "PASS_COMPONENT",
  "PASS_RUNTIME",
  "PASS_RUNTIME_WITH_GAP",
  "PASS_COMPONENT_WITH_RUNTIME_GAP",
  "RUNTIME_ONLY_WITH_GAP",
]);

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (quoted) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      if (row.some((v) => v.length)) rows.push(row);
      row = [];
      cell = "";
    } else if (ch !== "\r") {
      cell += ch;
    }
  }
  if (cell.length || row.length) {
    row.push(cell);
    if (row.some((v) => v.length)) rows.push(row);
  }
  if (!rows.length) return [];
  const header = rows[0];
  return rows.slice(1).map((cells) => Object.fromEntries(header.map((h, i) => [h, cells[i] || ""])));
}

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

function hasSelftestEntrypoint(source) {
  return /process\.argv/.test(source) &&
    (/--selftest|selftest|ALL PASS|FAILURE\(S\)|self-test/i.test(source));
}

function loadRows(path) {
  return existsSync(path) ? parseCsv(readFileSync(path, "utf8")) : [];
}

function rowsToCsv(rows) {
  return requiredColumns.map(csvEscape).join(",") + "\n" +
    rows.map((row) => requiredColumns.map((col) => csvEscape(row[col])).join(",")).join("\n") + "\n";
}

function matrixStatusForCoverage(status = "") {
  if (statusAllow.has(status)) return status;
  if (status === "PASS_PROBE") return "PASS_RUNTIME";
  if (status === "PASS_PROBE_WITH_GAP") return "PASS_RUNTIME_WITH_GAP";
  if (status === "PASS_CONTRACT") return "PASS_COMPONENT";
  return "";
}

function coverageRowHasGap(row) {
  return /GAP|WITH_GAP/.test(row.coverage_status || "") ||
    /not proven|needs|gap|future|pending|remains pending/i.test(row.gap_or_next_probe || "");
}

function refreshedCoverageRow(row, organ, rel, exported, hasSelftest, matrixRow = null) {
  let coverageStatus = row.coverage_status || "PASS_COMPONENT_WITH_RUNTIME_GAP";
  let gap = row.gap_or_next_probe || "Runtime utility proof remains pending";
  const hasDefaultGap = /^(New catalog organ; )?Runtime utility proof remains pending$/i.test(gap);
  const matrixCoverageStatus = matrixStatusForCoverage(matrixRow?.latest_proof_status || "");
  if (hasDefaultGap && matrixCoverageStatus) {
    coverageStatus = matrixCoverageStatus;
    gap = matrixRow.gap_or_risk || matrixRow.proof_evidence || gap;
  }
  if (matrixCoverageStatus && /^PASS_RUNTIME/.test(matrixCoverageStatus) && !/^PASS_RUNTIME/.test(coverageStatus)) {
    coverageStatus = matrixCoverageStatus;
    gap = matrixRow.gap_or_risk || matrixRow.proof_evidence || gap;
  }
  if (coverageStatus === "RUNTIME_ONLY_WITH_GAP" && hasSelftest) {
    coverageStatus = "PASS_COMPONENT_WITH_RUNTIME_GAP";
    if (/direct selftest|direct tool surface smoke|no-entrypoint|no entrypoint|needs direct/i.test(gap)) {
      gap = "Direct selftest now exists; live benchmark-quality or utility lift remains pending";
    }
  }
  return {
    organ_id: organ.id,
    layer: organ.layer,
    component_path: rel,
    public_export: exported ? "yes" : "no",
    selftest_entrypoint: hasSelftest ? "yes" : "no",
    proof_matrix_row: row.proof_matrix_row || "",
    coverage_status: coverageStatus,
    gap_or_next_probe: gap,
  };
}

const failures = [];
const notes = [];
const gaps = [];

const organs = societyOrganCatalog();
const edges = organCatalogEdges(organs);
const disconnected = disconnectedOrganIds(organs, edges);
if (disconnected.length) failures.push("disconnected catalog organs: " + disconnected.join(", "));
else notes.push("organ catalog graph connected: organs=" + organs.length + " edges=" + edges.length);

const coverageRows = loadRows(coveragePath);
const matrixRows = loadRows(matrixPath);
const matrixById = new Map(matrixRows.map((row) => [row.component_id, row]));
const indexText = existsSync(indexPath) ? readFileSync(indexPath, "utf8") : "";

if (!coverageRows.length && !shouldWrite) failures.push("organ proof coverage CSV missing or empty: " + coveragePath);
if (coverageRows.length) {
  for (const col of requiredColumns) {
    if (!(col in coverageRows[0])) failures.push("missing required coverage CSV column: " + col);
  }
}

const coverageById = new Map();
for (const row of coverageRows) {
  if (!row.organ_id) failures.push("coverage row with empty organ_id");
  if (coverageById.has(row.organ_id)) failures.push("duplicate coverage row: " + row.organ_id);
  coverageById.set(row.organ_id, row);
  if (!statusAllow.has(row.coverage_status)) failures.push(row.organ_id + ": unknown coverage_status " + row.coverage_status);
  if (row.proof_matrix_row && !matrixById.has(row.proof_matrix_row)) {
    failures.push(row.organ_id + ": proof_matrix_row not found: " + row.proof_matrix_row);
  }
}

let exportedCount = 0;
let selftestCount = 0;
let componentCount = 0;
const refreshedRows = [];
for (const organ of organs) {
  let row = coverageById.get(organ.id);
  const rel = componentPath(organ);
  const full = resolve(repo, rel);
  const source = existsSync(full) ? readFileSync(full, "utf8") : "";
  const exported = indexText.includes(exportSpec(organ));
  const hasSelftest = hasSelftestEntrypoint(source);
  if (!row) {
    if (shouldWrite) {
      row = {
        organ_id: organ.id,
        layer: organ.layer,
        component_path: rel,
        public_export: exported ? "yes" : "no",
        selftest_entrypoint: hasSelftest ? "yes" : "no",
        proof_matrix_row: matrixById.has(organ.id) ? organ.id : "",
        coverage_status: "PASS_COMPONENT_WITH_RUNTIME_GAP",
        gap_or_next_probe: "New catalog organ; runtime utility proof remains pending",
      };
      notes.push("seeded missing coverage row: " + organ.id);
    } else {
      failures.push("missing organ coverage row: " + organ.id);
      continue;
    }
  }
  refreshedRows.push(refreshedCoverageRow(row, organ, rel, exported, hasSelftest, matrixById.get(row.proof_matrix_row || organ.id)));
  if (row.layer !== organ.layer) failures.push(organ.id + ": stale layer " + row.layer + " != " + organ.layer);
  if (row.component_path !== rel) failures.push(organ.id + ": stale component_path " + row.component_path + " != " + rel);
  if (!existsSync(full)) failures.push(organ.id + ": missing component file " + rel);
  else componentCount += 1;
  if (!exported) failures.push(organ.id + ": not exported from rsi/index.mjs via " + exportSpec(organ));
  else exportedCount += 1;
  if (!shouldWrite && (row.public_export || "").toLowerCase() !== (exported ? "yes" : "no")) {
    failures.push(organ.id + ": public_export column stale");
  }
  if (!shouldWrite && (row.selftest_entrypoint || "").toLowerCase() !== (hasSelftest ? "yes" : "no")) {
    failures.push(organ.id + ": selftest_entrypoint column stale");
  }
  if (hasSelftest) selftestCount += 1;
  if (!hasSelftest && row.coverage_status === "PASS_COMPONENT") {
    failures.push(organ.id + ": PASS_COMPONENT requires a selftest or runtime proof status");
  }
}

for (const row of coverageRows) {
  if (!organs.some((organ) => organ.id === row.organ_id)) {
    failures.push("coverage row is not in base organ catalog: " + row.organ_id);
  }
}

for (const row of (refreshedRows.length === organs.length ? refreshedRows : coverageRows)) {
  if (coverageRowHasGap(row)) gaps.push(row.organ_id);
}

if (componentCount === organs.length) notes.push("all catalog organ component files exist");
if (exportedCount === organs.length) notes.push("all catalog organs are publicly exported through rsi/index.mjs");
notes.push("catalog organs with selftest/direct-test entrypoints: " + selftestCount + "/" + organs.length);
const reportRows = refreshedRows.length === organs.length ? refreshedRows : coverageRows;
notes.push("coverage rows linked to component proof matrix rows: " + reportRows.filter((row) => matrixById.has(row.proof_matrix_row)).length + "/" + reportRows.length);

if (shouldWrite && refreshedRows.length === organs.length) {
  mkdirSync(dirname(coveragePath), { recursive: true });
  writeFileSync(coveragePath, rowsToCsv(refreshedRows));
  notes.push("wrote " + coveragePath.replace(repo + "/", ""));
}

const verdict = failures.length ? "FAIL" : (gaps.length ? "PASS_WITH_GAPS" : "PASS_RUNTIME_PROVEN");
console.log("[rsi-organ-proof-coverage] verdict=" + verdict + " organs=" + organs.length + " rows=" + coverageRows.length + " gaps=" + gaps.length + " notes=" + notes.length + " failures=" + failures.length);
if (gaps.length) console.log("  NOT RUNTIME-VERIFIED: structural coverage passed, but " + gaps.length + " organ(s) still lack complete runtime utility proof");
for (const note of notes) console.log("  ok " + note);
if (gaps.length) console.log("  gaps tracked: " + gaps.join(", "));
for (const failure of failures) console.log("  FAIL " + failure);
process.exitCode = failures.length || (strictRuntime && gaps.length) ? 1 : 0;

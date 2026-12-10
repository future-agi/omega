#!/usr/bin/env node
// all-components-qc - one reviewable proof matrix across organs, runtime features,
// tool features, component contracts, benchmark quality, and hard-probe plans.
//
// This component is read-only. It joins existing proof CSVs; it does not turn
// runtime activation into a benchmark-quality claim.

import { fileURLToPath } from "node:url";
import { csvEscape } from "./proof-csv.mjs";

export const ALL_COMPONENTS_QC_PROTOCOL = "omega-all-components-qc/v0";

export const ALL_COMPONENTS_QC_COLUMNS = [
  "row_id",
  "row_type",
  "layer",
  "scope",
  "owner_requirement",
  "implementation_files",
  "wiring_status",
  "runtime_status",
  "proof_status",
  "latest_ts",
  "task_or_instance",
  "evidence",
  "gap_or_next_probe",
  "probe_command",
  "source_csv",
];

export { csvEscape };

export function rowsToCsv(rows = [], columns = ALL_COMPONENTS_QC_COLUMNS) {
  return [
    columns.map(csvEscape).join(","),
    ...rows.map((row) => columns.map((column) => csvEscape(row[column])).join(",")),
  ].join("\n") + "\n";
}

export function parseCsv(text = "") {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  const input = String(text || "");
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const next = input[i + 1];
    if (quoted) {
      if (ch === "\"" && next === "\"") {
        cell += "\"";
        i += 1;
      } else if (ch === "\"") quoted = false;
      else cell += ch;
      continue;
    }
    if (ch === "\"") quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      if (row.some((value) => value.length)) rows.push(row);
      row = [];
      cell = "";
    } else if (ch !== "\r") cell += ch;
  }
  if (cell.length || row.length) {
    row.push(cell);
    if (row.some((value) => value.length)) rows.push(row);
  }
  if (!rows.length) return [];
  const header = rows[0];
  return rows.slice(1).map((cells) => Object.fromEntries(header.map((h, i) => [h, cells[i] || ""])));
}

function clean(value, max = 1000) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function passFail(value) {
  const text = String(value || "");
  if (!text) return "";
  if (/^(PASS|yes|ACTIVE|RUNTIME_ACTIVE|PASS_)/i.test(text)) return "PASS";
  if (/^(FAIL|WIRING_FAIL|COVERAGE_GAP)/i.test(text)) return "FAIL";
  return text;
}

function runtimeStatus(value) {
  const text = String(value || "");
  if (/^(ACTIVE|RUNTIME_ACTIVE|PASS_HONEST_SOLVE|FAIL_EXECUTION|SKIP_INFRA|ATTEMPTED)/i.test(text)) return "RUNTIME_ACTIVE";
  if (/^PLANNED/i.test(text)) return "PLANNED";
  if (/NO_RUNTIME|NO_ATTEMPT|NOT_STARTED/i.test(text)) return "NO_RUNTIME_SIGNAL";
  return text || "";
}

function proofClass(value) {
  const text = String(value || "");
  if (!text) return "";
  if (/^(ACTIVE_PROVEN|PASS_RUNTIME|PASS_PROBE|PASS_COMPONENT|PASS_CONTRACT|PASS_HONEST_SOLVE)/.test(text) && !/GAP/.test(text)) return "PROVEN";
  if (/GAP|ACTIVE_WITH_GAP|FAIL_EXECUTION|SKIP_INFRA|NO_ATTEMPT|ATTEMPTED_UNKNOWN|PLANNED/.test(text)) return "WITH_GAP";
  if (/^(FAIL|WIRING_FAIL|COVERAGE_GAP)/.test(text)) return "FAIL";
  return text;
}

function organRow(row = {}) {
  return {
    row_id: clean(row.organ_id, 160),
    row_type: "organ",
    layer: clean(row.layer, 80),
    scope: "catalog organ",
    owner_requirement: clean(row.proof_matrix_row || row.organ_id, 500),
    implementation_files: clean(row.component_path, 800),
    wiring_status: passFail(row.wiring_status),
    runtime_status: runtimeStatus(row.runtime_status || row.activation_status),
    proof_status: clean(row.proof_status || row.coverage_status, 120),
    latest_ts: clean(row.activation_latest_ts, 80),
    task_or_instance: clean(row.activation_task_key, 220),
    evidence: clean([row.activation_signal, row.coverage_status].filter(Boolean).join(" | "), 900),
    gap_or_next_probe: clean(row.gap_or_next_probe, 1400),
    probe_command: "",
    source_csv: "COMPONENT_WIRING_QC.csv",
  };
}

function featureRow(row = {}, rowType, sourceCsv) {
  return {
    row_id: clean(row.feature_id, 160),
    row_type: rowType,
    layer: clean(row.layer, 80),
    scope: rowType === "tool_feature" ? "tool/forge feature" : "society runtime feature",
    owner_requirement: clean(row.owner_requirement, 800),
    implementation_files: clean(row.implementation_files, 900),
    wiring_status: passFail(row.wiring_status),
    runtime_status: runtimeStatus(row.runtime_status),
    proof_status: clean(row.proof_status, 120),
    latest_ts: "",
    task_or_instance: "",
    evidence: clean(row.evidence, 1400),
    gap_or_next_probe: clean(row.gap_or_next_probe, 1400),
    probe_command: "",
    source_csv: sourceCsv,
  };
}

function componentProofRow(row = {}) {
  return {
    row_id: clean(row.component_id, 160),
    row_type: "component_contract",
    layer: clean(row.layer, 80),
    scope: "transcript/component requirement",
    owner_requirement: clean(row.owner_requirement, 900),
    implementation_files: clean(row.implementation_files, 900),
    wiring_status: /FAIL|NOT_STARTED/.test(String(row.latest_proof_status || "")) ? "FAIL" : "PASS",
    runtime_status: /RUNTIME|PROBE/.test(String(row.latest_proof_status || "")) ? "RUNTIME_ACTIVE" : "COMPONENT_ONLY",
    proof_status: clean(row.latest_proof_status, 120),
    latest_ts: "",
    task_or_instance: "",
    evidence: clean(row.proof_evidence || row.wiring_check, 1400),
    gap_or_next_probe: clean(row.gap_or_risk || row.tb2_swe_probe, 1400),
    probe_command: clean(row.runtime_or_test_command, 1200),
    source_csv: "COMPONENT_PROOF_MATRIX.csv",
  };
}

function benchmarkRow(row = {}) {
  const task = clean(row.task, 240);
  return {
    row_id: clean([row.benchmark, task || row.row_type || row.skillset].filter(Boolean).join(":"), 220),
    row_type: "benchmark_probe",
    layer: "benchmark",
    scope: clean(row.skillset || row.row_type, 240),
    owner_requirement: clean(row.gap_owner || row.row_type, 500),
    implementation_files: "",
    wiring_status: "PASS",
    runtime_status: runtimeStatus(row.proof_status),
    proof_status: clean(row.proof_status, 160),
    latest_ts: clean(row.latest_ts, 80),
    task_or_instance: task,
    evidence: clean(row.evidence || ("attempts=" + (row.attempts || "0") + " honest_wins=" + (row.honest_wins || "0") + " oracle=" + (row.latest_oracle || "")), 1400),
    gap_or_next_probe: clean([row.gap_detail, row.next_action].filter(Boolean).join(" | "), 1400),
    probe_command: "",
    source_csv: "BENCHMARK_QUALITY_PROOF.csv",
  };
}

function hardProbeRow(row = {}) {
  return {
    row_id: clean(row.organ_id, 160),
    row_type: "hard_probe_plan",
    layer: clean(row.gap_class, 80),
    scope: clean(row.benchmark, 120),
    owner_requirement: clean(row.required_runtime_signal, 900),
    implementation_files: "",
    wiring_status: row.proof_command ? "PASS" : "FAIL",
    runtime_status: "PLANNED",
    proof_status: "PLANNED_WITH_GAP",
    latest_ts: "",
    task_or_instance: clean(row.task_or_instance, 240),
    evidence: clean(row.proposed_probe, 1000),
    gap_or_next_probe: clean(row.required_runtime_signal, 1400),
    probe_command: clean(row.proof_command, 1200),
    source_csv: "HARD_PROBE_GAP_PLAN.csv",
  };
}

export function buildAllComponentsQcRows({
  componentWiringRows = [],
  societyRuntimeRows = [],
  toolForgeRows = [],
  componentProofRows = [],
  benchmarkQualityRows = [],
  hardProbeRows = [],
} = {}) {
  return [
    ...componentWiringRows.map(organRow),
    ...societyRuntimeRows.map((row) => featureRow(row, "society_runtime_feature", "SOCIETY_RUNTIME_INTEGRATION_QC.csv")),
    ...toolForgeRows.map((row) => featureRow(row, "tool_feature", "TOOL_FORGE_INTEGRATION_QC.csv")),
    ...componentProofRows.map(componentProofRow),
    ...benchmarkQualityRows.map(benchmarkRow),
    ...hardProbeRows.map(hardProbeRow),
  ].filter((row) => row.row_id);
}

export function allComponentsQcSummary(rows = []) {
  const total = rows.length;
  const byType = {};
  for (const row of rows) byType[row.row_type] = (byType[row.row_type] || 0) + 1;
  const wiringFailures = rows.filter((row) => row.wiring_status === "FAIL").map((row) => row.row_type + ":" + row.row_id);
  const runtimeActive = rows.filter((row) => row.runtime_status === "RUNTIME_ACTIVE").length;
  const planned = rows.filter((row) => row.runtime_status === "PLANNED").length;
  const proven = rows.filter((row) => proofClass(row.proof_status) === "PROVEN").length;
  const withGap = rows.filter((row) => proofClass(row.proof_status) === "WITH_GAP").length;
  const proofFailures = rows.filter((row) => proofClass(row.proof_status) === "FAIL").map((row) => row.row_type + ":" + row.row_id);
  return { total, byType, wiringFailures, proofFailures, runtimeActive, planned, proven, withGap };
}

export function runAllComponentsQcSelftest() {
  const rows = buildAllComponentsQcRows({
    componentWiringRows: [{ organ_id: "brain-memory", layer: "memory", component_path: "rsi/components/brain-memory.mjs", wiring_status: "PASS", runtime_status: "ACTIVE", proof_status: "ACTIVE_WITH_GAP", activation_signal: "audit:context", gap_or_next_probe: "benchmark lift pending" }],
    societyRuntimeRows: [{ feature_id: "society-mesh-bus", layer: "mesh", owner_requirement: "mesh", implementation_files: "rsi/runtime/omega-org.mjs", wiring_status: "PASS", runtime_status: "RUNTIME_ACTIVE", proof_status: "PASS_RUNTIME_WITH_GAP" }],
    toolForgeRows: [{ feature_id: "tool-search-use", layer: "tools", owner_requirement: "tools", implementation_files: "rsi/runtime/omega-org.mjs", wiring_status: "PASS", runtime_status: "RUNTIME_ACTIVE", proof_status: "PASS_RUNTIME" }],
    componentProofRows: [{ component_id: "component-wiring-qc", layer: "self-observation", latest_proof_status: "PASS_COMPONENT", proof_evidence: "ok" }],
    benchmarkQualityRows: [{ benchmark: "tb2", task: "path-tracing-reverse", skillset: "graphics", proof_status: "FAIL_EXECUTION_WITH_TEAM", attempts: "1", honest_wins: "0" }],
    hardProbeRows: [{ organ_id: "lineage-memory", gap_class: "memory", benchmark: "tb2+swe", task_or_instance: "two-task alternating probe", required_runtime_signal: "lineage-memory route", proof_command: "node rsi/runtime/omega-org.mjs" }],
  });
  const summary = allComponentsQcSummary(rows);
  let pass = 0;
  let fail = 0;
  const ok = (name, condition) => {
    if (condition) pass += 1;
    else {
      fail += 1;
      console.error("[all-components-qc-selftest] FAIL " + name);
    }
  };
  ok("emits all row types", Object.keys(summary.byType).length === 6);
  ok("keeps runtime gaps honest", summary.withGap >= 3);
  ok("no wiring failures in happy sample", summary.wiringFailures.length === 0);
  ok("csv roundtrip", parseCsv(rowsToCsv(rows)).length === rows.length);
  console.log("[all-components-qc-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runAllComponentsQcSelftest() ? 0 : 1;
}

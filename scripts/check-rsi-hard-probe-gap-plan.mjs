#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hardProbeRuntimeCommand } from "../rsi/components/hard-probe-runtime-plan.mjs";
import { csvEscape } from "../rsi/components/proof-csv.mjs";
import { resolveRsiProofLayout } from "../rsi/runtime/proof-layout.mjs";

const COLUMNS = [
  "organ_id",
  "gap_class",
  "benchmark",
  "task_or_instance",
  "proposed_probe",
  "required_runtime_signal",
  "proof_command",
];

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const proofLayout = resolveRsiProofLayout({ repositoryRoot: repo });
const activationPath = proofLayout.csv("ORGAN_ACTIVATION_PROOF.csv");
const benchmarkQualityPath = proofLayout.csv("BENCHMARK_QUALITY_PROOF.csv");
const outputPath = proofLayout.csv("HARD_PROBE_GAP_PLAN.csv");
const shouldWrite = process.argv.includes("--write");

function parseCsv(text) {
  const records = [];
  let record = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    const next = text[index + 1];
    if (quoted) {
      if (character === '"' && next === '"') {
        cell += '"';
        index += 1;
      } else if (character === '"') quoted = false;
      else cell += character;
    } else if (character === '"') quoted = true;
    else if (character === ",") {
      record.push(cell);
      cell = "";
    } else if (character === "\n") {
      record.push(cell);
      if (record.some(Boolean)) records.push(record);
      record = [];
      cell = "";
    } else if (character !== "\r") cell += character;
  }
  if (cell || record.length) {
    record.push(cell);
    if (record.some(Boolean)) records.push(record);
  }
  if (!records.length) return [];
  const header = records[0];
  return records.slice(1).map((cells) => Object.fromEntries(header.map((name, index) => [name, cells[index] || ""])));
}

function readCsv(path) {
  return existsSync(path) ? parseCsv(readFileSync(path, "utf8")) : [];
}

function rowsToCsv(rows) {
  return [
    COLUMNS.map(csvEscape).join(","),
    ...rows.map((row) => COLUMNS.map((column) => csvEscape(row[column])).join(",")),
  ].join("\n") + "\n";
}

function cleanId(value) {
  return String(value || "unknown").replace(/\*+$/, "").replace(/[^A-Za-z0-9_.:-]+/g, "_");
}

function exactBenchmarkCommand(row) {
  const benchmark = String(row.benchmark || "").toLowerCase();
  const task = String(row.task || "").trim();
  if (!task || task.endsWith("*") || !["tb2", "swe"].includes(benchmark)) {
    return "node scripts/check-rsi-benchmark-quality-proof.mjs --write";
  }
  return hardProbeRuntimeCommand({
    benchmark,
    task,
    extraEnv: {
      OMEGA_CANONICAL_RUNS: proofLayout.runtimeRoot,
      OMEGA_BRAIN_DIR: proofLayout.brainRoot,
      OMEGA_CTX: proofLayout.contextRoot,
    },
  });
}

function benchmarkGapRow(row) {
  const status = String(row.proof_status || "NO_ATTEMPT");
  const benchmark = String(row.benchmark || "").toLowerCase();
  const task = String(row.task || "");
  return {
    organ_id: "benchmark-quality:" + benchmark + ":" + cleanId(task),
    gap_class: "benchmark-quality:" + (row.gap_owner || "unattempted"),
    benchmark,
    task_or_instance: task,
    proposed_probe: row.next_action || "Run one bounded task and regenerate benchmark quality proof.",
    required_runtime_signal: [
      "current_status=" + status,
      row.gap_detail ? "gap=" + row.gap_detail : "",
      "required=fresh external oracle row; no result is inferred from plan creation",
    ].filter(Boolean).join("; "),
    proof_command: exactBenchmarkCommand(row),
  };
}

function activationGapRow(row) {
  return {
    organ_id: row.organ_id,
    gap_class: "organ-activation:" + (row.layer || "unknown"),
    benchmark: "",
    task_or_instance: row.task_key || "",
    proposed_probe: "Exercise this organ through a focused public selftest or runtime path, then regenerate activation proof.",
    required_runtime_signal: "A current audit, ledger, context, or state signal recognized by organ-activation-proof; no activation is inferred from source wiring.",
    proof_command: "node scripts/check-rsi-organ-activation-proof.mjs --write",
  };
}

const failures = [];
if (!existsSync(activationPath)) failures.push("activation proof CSV missing: " + activationPath);
if (!existsSync(benchmarkQualityPath)) failures.push("benchmark quality proof CSV missing: " + benchmarkQualityPath);

const benchmarkRows = readCsv(benchmarkQualityPath)
  .filter((row) => row.row_type === "hard-probe")
  .filter((row) => !/^PASS_/.test(String(row.proof_status || "")))
  .map(benchmarkGapRow);
const activationRows = readCsv(activationPath)
  .filter((row) => row.activation_status === "NO_RUNTIME_SIGNAL")
  .map(activationGapRow);
const planRows = [...benchmarkRows, ...activationRows];

if (shouldWrite) {
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, rowsToCsv(planRows));
}

console.log("[rsi-hard-probe-gap-plan] benchmarkGaps=" + benchmarkRows.length + " activationGaps=" + activationRows.length + " planned=" + planRows.length + " failures=" + failures.length);
if (shouldWrite) console.log("  wrote " + outputPath.replace(repo + "/", ""));
for (const row of planRows.slice(0, 12)) console.log("  plan " + row.organ_id + " -> " + (row.benchmark || "activation refresh") + " " + row.task_or_instance);
if (planRows.length > 12) console.log("  plan ... +" + (planRows.length - 12) + " more");
for (const failure of failures) console.error("  FAIL " + failure);
process.exitCode = failures.length ? 1 : 0;

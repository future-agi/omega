#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveRsiProofLayout } from "../rsi/runtime/proof-layout.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const proofLayout = resolveRsiProofLayout({ repositoryRoot: repo });
const planPath = proofLayout.csv("HARD_PROBE_GAP_PLAN.csv");

function parseArgs(argv) {
  const out = { execute: false, refresh: true, index: 0 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--execute") out.execute = true;
    else if (arg === "--dry-run") out.execute = false;
    else if (arg === "--no-refresh") out.refresh = false;
    else if (arg === "--index") out.index = Math.max(0, Number(argv[++i]) || 0);
    else if (arg.startsWith("--index=")) out.index = Math.max(0, Number(arg.slice("--index=".length)) || 0);
    else if (arg === "--organ") out.organ = argv[++i] || "";
    else if (arg.startsWith("--organ=")) out.organ = arg.slice("--organ=".length);
    else if (arg === "--benchmark") out.benchmark = argv[++i] || "";
    else if (arg.startsWith("--benchmark=")) out.benchmark = arg.slice("--benchmark=".length);
    else if (arg === "--task") out.task = argv[++i] || "";
    else if (arg.startsWith("--task=")) out.task = arg.slice("--task=".length);
    else if (arg === "--help" || arg === "-h") out.help = true;
  }
  return out;
}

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
      } else if (ch === '"') quoted = false;
      else cell += ch;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      if (row.some(Boolean)) rows.push(row);
      row = [];
      cell = "";
    } else if (ch !== "\r") cell += ch;
  }
  if (cell.length || row.length) {
    row.push(cell);
    if (row.some(Boolean)) rows.push(row);
  }
  if (!rows.length) return [];
  const header = rows[0];
  return rows.slice(1).map((cells) => Object.fromEntries(header.map((h, i) => [h, cells[i] || ""])));
}

function selectRow(rows, options) {
  const filtered = rows.filter((row) => {
    if (!row || !row.proof_command || !commandLooksDeep(row.proof_command)) return false;
    if (options.organ && row.organ_id !== options.organ) return false;
    if (options.benchmark && String(row.benchmark || "").toLowerCase() !== String(options.benchmark).toLowerCase()) return false;
    if (options.task && !String(row.task_or_instance || "").includes(options.task)) return false;
    return true;
  });
  return filtered[options.index] || null;
}

function printHelp() {
  console.log([
    "Usage: node scripts/run-rsi-hard-probe.mjs [--execute] [--index N] [--organ ID] [--benchmark tb2|swe] [--task TEXT]",
    "",
    "Default mode is dry-run. It refreshes HARD_PROBE_GAP_PLAN.csv, selects one row, and prints the exact command.",
    "Use --execute only when you want to launch the long-running one-task probe.",
  ].join("\n"));
}

function refreshPlan() {
  const executionEnv = {
    ...process.env,
    OMEGA_CANONICAL_RUNS: proofLayout.runtimeRoot,
    OMEGA_BRAIN_DIR: proofLayout.brainRoot,
    OMEGA_CTX: proofLayout.contextRoot,
  };
  const activation = spawnSync(process.execPath, ["scripts/check-rsi-organ-activation-proof.mjs", "--write"], {
    cwd: repo,
    encoding: "utf8",
    stdio: "pipe",
    env: executionEnv,
  });
  if (activation.stdout) process.stdout.write(activation.stdout);
  if (activation.stderr) process.stderr.write(activation.stderr);
  if (activation.status !== 0) return false;

  const quality = spawnSync(process.execPath, ["scripts/check-rsi-benchmark-quality-proof.mjs", "--write"], {
    cwd: repo,
    encoding: "utf8",
    stdio: "pipe",
    env: executionEnv,
  });
  if (quality.stdout) process.stdout.write(quality.stdout);
  if (quality.stderr) process.stderr.write(quality.stderr);
  if (quality.status !== 0) return false;

  const r = spawnSync(process.execPath, ["scripts/check-rsi-hard-probe-gap-plan.mjs", "--write"], {
    cwd: repo,
    encoding: "utf8",
    stdio: "pipe",
    env: executionEnv,
  });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  return r.status === 0;
}

function commandLooksDeep(command) {
  const text = String(command || "");
  if (!/node rsi\/runtime\/omega-org\.mjs/.test(text)) return false;
  if (/OMEGA_ORG_HARD_PROBE=1/.test(text)) return false;
  if (/(OMEGA_ORG_CELL_ROLE_TB2_WALL_MS|OMEGA_ORG_CELL_ROLE_SWE_WALL_MS)=([0-9]+)/.test(text)) {
    const n = Number(text.match(/(?:OMEGA_ORG_CELL_ROLE_TB2_WALL_MS|OMEGA_ORG_CELL_ROLE_SWE_WALL_MS)=([0-9]+)/)?.[1] || 0);
    return n >= 60000;
  }
  return true;
}

const options = parseArgs(process.argv.slice(2));
if (options.help) {
  printHelp();
  process.exit(0);
}

if (options.refresh && !refreshPlan()) {
  console.error("[run-rsi-hard-probe] failed to refresh hard probe plan");
  process.exit(1);
}
if (!existsSync(planPath)) {
  console.error("[run-rsi-hard-probe] missing plan: " + planPath);
  process.exit(1);
}

const rows = parseCsv(readFileSync(planPath, "utf8"));
const row = selectRow(rows, options);
if (!row) {
  console.error("[run-rsi-hard-probe] no matching probe row");
  process.exit(1);
}

const command = row.proof_command;
console.log("[run-rsi-hard-probe] selected " + row.organ_id + " -> " + row.benchmark + " " + row.task_or_instance);
console.log("[run-rsi-hard-probe] command:");
console.log(command);
if (!commandLooksDeep(command)) {
  console.error("[run-rsi-hard-probe] refusing command without deep-probe runtime budget");
  process.exit(1);
}
if (!options.execute) {
  console.log("[run-rsi-hard-probe] dry-run only; add --execute to launch");
  process.exit(0);
}

const result = spawnSync("bash", ["-lc", command], {
  cwd: repo,
  stdio: "inherit",
  env: {
    ...process.env,
    OMEGA_CANONICAL_RUNS: proofLayout.runtimeRoot,
    OMEGA_BRAIN_DIR: proofLayout.brainRoot,
    OMEGA_CTX: proofLayout.contextRoot,
  },
});
process.exitCode = result.status == null ? 1 : result.status;

#!/usr/bin/env node
// tb-diagnose.mjs — per-task TB telemetry diagnosis harness.
//
// Usage:
//   node examples/terminal-bench/tb-diagnose.mjs <jobs-dir>
//
// For each task found under <jobs-dir>, reads:
//   - <trial-dir>/result.json           (resolved reward — the official TB result)
//   - <trial-dir>/result.json.code-worker.json.tb-telemetry.jsonl  (component events)
//
// Builds a TbDiagnosis per task via analyzeTbTrajectory, aggregates them via
// aggregateTbDiagnoses, and prints renderTbDiagnosisReport to stdout.
//
// Fail-soft on missing telemetry files: tasks with no .tb-telemetry.jsonl are
// treated as unattributed (empty events list, resolved determined by result.json).

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";

const _require = createRequire(import.meta.url);

// ─── Paths ───────────────────────────────────────────────────────────────────

const jobsDir = process.argv[2];
if (!jobsDir) {
  console.error("Usage: node tb-diagnose.mjs <jobs-dir>");
  process.exit(1);
}
const jobsDirAbs = resolve(jobsDir);
if (!existsSync(jobsDirAbs)) {
  console.error(`jobs-dir not found: ${jobsDirAbs}`);
  process.exit(1);
}

// ─── Load core dist modules (lazy, fail-soft) ────────────────────────────────

const CORE_DIST = new URL("../../packages/core/dist/", import.meta.url).pathname;

async function loadCoreModule(name) {
  try {
    return await import(`${CORE_DIST}${name}`);
  } catch (err) {
    return undefined;
  }
}

// ─── File helpers ─────────────────────────────────────────────────────────────

function readJsonFile(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return undefined;
  }
}

function readJsonlLines(filePath) {
  try {
    const raw = readFileSync(filePath, "utf8");
    const lines = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        lines.push(JSON.parse(trimmed));
      } catch {
        // Malformed line — skip silently.
      }
    }
    return lines;
  } catch {
    return [];
  }
}

// ─── Trial discovery ──────────────────────────────────────────────────────────
// Real Harbor layout under <jobsDir>:
//   <jobsDir>/<timestamp>/<task>__<id>/result.json         (per-task result; reward in verifier_result)
//   <jobsDir>/<timestamp>/<task>__<id>/agent/<name>.tb-telemetry.jsonl
//
// The timestamp dir also has an aggregate result.json — skip it (no `__` in basename).
// We identify task dirs by the presence of `__` in the directory name.
// Falls back to scanning one extra level for runs where the jobsDir IS the timestamp dir.

function isTaskDir(name) {
  // Harbor task trial dirs are always named <task-name>__<trial-id> (contain `__`).
  // Timestamp aggregate dirs like `2026-06-13__16-35-14` also contain `__` but are NOT
  // task dirs — they have no `agent/` subdirectory.  We filter those out in findTaskDirs.
  return name.includes("__");
}

function findTaskDirs(dir) {
  // Scan <dir> for <task>__<id> directories.
  // A valid task trial dir must have:
  //   - `__` in its name (Harbor convention)
  //   - a result.json file
  //   - an agent/ subdirectory (distinguishes task trials from timestamp aggregate dirs)
  const tasks = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return tasks;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!isTaskDir(entry.name)) continue;
    const taskPath = join(dir, entry.name);
    const directResult = join(taskPath, "result.json");
    const agentDir = join(taskPath, "agent");
    // Require agent/ to exist — skips timestamp aggregate dirs which lack it.
    if (existsSync(directResult) && existsSync(agentDir)) {
      tasks.push({ name: entry.name, taskPath, resultPath: directResult, agentDir });
    }
  }
  return tasks;
}

function findTrialDirs(dir) {
  // Try dir itself as containing task dirs (layout: <jobsDir>/<task>__<id>/result.json).
  let tasks = findTaskDirs(dir);
  if (tasks.length > 0) return tasks;

  // Try one level deeper: <jobsDir>/<timestamp>/<task>__<id>/result.json.
  // The timestamp dir is the first (and usually only) subdirectory.
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const sub = join(dir, entry.name);
    const subTasks = findTaskDirs(sub);
    tasks.push(...subTasks);
  }
  return tasks;
}

function taskIdFromDirName(name) {
  // `task-name__trial-id` → "task-name"
  if (name.includes("__")) return name.split("__")[0];
  return name.replace(/(?:attempt|trial)[_-]?\d+.*$/i, "").replace(/[_.-]+$/, "") || name;
}

function findTelemetryPath(agentDir) {
  // Primary: result.json.code-worker.json.tb-telemetry.jsonl (bridge default)
  const primary = join(agentDir, "result.json.code-worker.json.tb-telemetry.jsonl");
  if (existsSync(primary)) return primary;
  // Also try omega-tb-result.json.code-worker.json.tb-telemetry.jsonl (Harbor agent dir name)
  const harborPrimary = join(agentDir, "omega-tb-result.json.code-worker.json.tb-telemetry.jsonl");
  if (existsSync(harborPrimary)) return harborPrimary;
  // Fallback: any *.tb-telemetry.jsonl in the agent dir.
  try {
    const entries = readdirSync(agentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(".tb-telemetry.jsonl")) {
        return join(agentDir, entry.name);
      }
    }
  } catch {
    // Fall through to undefined.
  }
  return undefined;
}

function resolvedFromResult(result) {
  // Harbor per-task result.json: reward is in verifier_result.rewards.reward (1.0 = pass).
  if (result && result.verifier_result && typeof result.verifier_result.rewards?.reward === "number") {
    return result.verifier_result.rewards.reward >= 1.0;
  }
  // Bridge own result file: has `ok: boolean` at the top level.
  if (result && typeof result.ok === "boolean") return result.ok;
  // Fallback: flat reward field.
  if (result && typeof result.reward === "number") return result.reward >= 1.0;
  return false;
}

// ─── Failure-mode signal extraction (feeds the classifier) ───────────────────
// Pulls TbRunSignals from artifacts the run already writes, so the report can name
// the failure MODE (turn-cap exhausted vs wrong-answer early stop vs crash) and its
// fix lever — not just the component. All reads are fail-soft (missing → undefined).

function listAgentFiles(agentDir) {
  try {
    return readdirSync(agentDir, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name);
  } catch {
    return [];
  }
}

function findBySuffix(agentDir, suffix) {
  // Exact-suffix match prefers the base artifact (shortest name) over attempt-N siblings:
  // ".trace.json" matches the base but NOT ".trace.json.attempt-1.json".
  const names = listAgentFiles(agentDir).filter((n) => n.endsWith(suffix));
  if (names.length === 0) return undefined;
  names.sort((a, b) => a.length - b.length);
  return join(agentDir, names[0]);
}

function findExact(agentDir, candidates) {
  const names = new Set(listAgentFiles(agentDir));
  for (const c of candidates) if (names.has(c)) return join(agentDir, c);
  return undefined;
}

function countTraceKind(trace, kind) {
  if (!Array.isArray(trace)) return 0;
  let n = 0;
  for (const e of trace) if (e && e.kind === kind) n += 1;
  return n;
}

function readTurnCap(agentDir) {
  // The attempt-0 turn cap is recorded in progress.json (code_worker_*attempt_start, maxTurns).
  const progPath = findBySuffix(agentDir, ".progress.json");
  const prog = progPath ? readJsonFile(progPath) : undefined;
  const events = prog && Array.isArray(prog.events) ? prog.events : [];
  for (const e of events) {
    if (e && e.attemptOrdinal === 0 && typeof e.maxTurns === "number" && /attempt_start/.test(String(e.stage ?? ""))) {
      return e.maxTurns;
    }
  }
  const envCap = Number(process.env.OMEGA_TB_MAX_TURNS);
  return Number.isFinite(envCap) && envCap > 0 ? envCap : 40;
}

function extractTbRunSignals(taskId, agentDir, result) {
  const turnCap = readTurnCap(agentDir);

  let reward;
  let rewardPresent = false;
  const vr = result?.verifier_result?.rewards?.reward;
  if (typeof vr === "number") {
    reward = vr;
    rewardPresent = true;
  } else if (typeof result?.reward === "number") {
    reward = result.reward;
    rewardPresent = true;
  }

  const tracePath = findBySuffix(agentDir, ".trace.json");
  const trace = tracePath ? readJsonFile(tracePath) : undefined;
  const hasAttempt0Trace = Array.isArray(trace) && trace.length > 0;
  const attempt0Turns = hasAttempt0Trace ? countTraceKind(trace, "model.requested") : undefined;
  const attempt0Commands = hasAttempt0Trace ? countTraceKind(trace, "tool.started") : undefined;

  const cwPath = findBySuffix(agentDir, ".code-worker.json");
  const cw = cwPath ? readJsonFile(cwPath) : undefined;
  const hasCodeWorkerContent = cw !== undefined;
  const content = typeof cw?.content === "string" ? cw.content : undefined;
  const finalContentLength = content !== undefined ? content.length : undefined;
  const finalContentDoneClaim =
    content !== undefined ? content.includes("OMEGA_TB_VERIFICATION") && /\bDONE\b/.test(content) : undefined;

  const bridgeResultPath = findExact(agentDir, ["omega-tb-result.json", "result.json"]);
  const bridgeResult = bridgeResultPath ? readJsonFile(bridgeResultPath) : undefined;
  const bv = bridgeResult?.bridge_verification;
  const proofGateStatus = typeof bv?.status === "string" ? bv.status : undefined;
  const proofGatePassed = typeof bv?.passed === "boolean" ? bv.passed : undefined;
  const missingFields = Array.isArray(bv?.missingFields) ? bv.missingFields : undefined;

  const metaPath = findExact(agentDir, ["omega-bridge.meta.json"]);
  const meta = metaPath ? readJsonFile(metaPath) : undefined;
  const bridgeTimedOut = typeof meta?.timed_out === "boolean" ? meta.timed_out : undefined;
  const bridgeReturnCode = typeof meta?.return_code === "number" ? meta.return_code : undefined;

  return {
    taskId,
    reward,
    rewardPresent,
    turnCap,
    attempt0Turns,
    attempt0Commands,
    proofGateStatus,
    proofGatePassed,
    missingFields,
    finalContentDoneClaim,
    finalContentLength,
    bridgeTimedOut,
    bridgeReturnCode,
    hasAttempt0Trace,
    hasCodeWorkerContent
  };
}

function renderFailureModeReport(classifierMod, classifications) {
  if (!classifierMod?.summarizeTbFailureModes || classifications.length === 0) return "";
  const hist = classifierMod.summarizeTbFailureModes(classifications);
  const lines = ["", "Failure modes (omega-tb-failure-classifier/v0):"];
  const entries = Object.entries(hist)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1]);
  const width = Math.max(...entries.map(([m]) => m.length), 1);
  for (const [mode, n] of entries) lines.push(`  ${mode.padEnd(width)}  ${n}`);
  // Dominant FAIL lever (what to fix next), excluding passes.
  const failLevers = {};
  for (const c of classifications) {
    if (c.resolved) continue;
    const lever = c.prescription?.lever ?? "none";
    failLevers[lever] = (failLevers[lever] ?? 0) + 1;
  }
  const leverEntries = Object.entries(failLevers).sort((a, b) => b[1] - a[1]);
  if (leverEntries.length > 0) {
    lines.push(`Dominant fix lever: ${leverEntries[0][0]} (${leverEntries[0][1]} failure${leverEntries[0][1] === 1 ? "" : "s"}).`);
  }
  lines.push("Per task (mode → lever):");
  for (const c of classifications) {
    const tag = c.resolved ? "PASS" : "FAIL";
    const ext = c.prescription?.adaptiveContinuationEligible ? " (budget-extendable)" : "";
    lines.push(`  [${tag}] ${c.taskId}: ${c.mode} → ${c.prescription?.lever ?? "none"}${ext}`);
  }
  return lines.join("\n");
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const [telemetryMod, diagnosisMod, classifierMod] = await Promise.all([
    loadCoreModule("tb-agent-telemetry.js"),
    loadCoreModule("tb-diagnosis.js"),
    loadCoreModule("tb-failure-classifier.js")
  ]);

  if (!telemetryMod || !diagnosisMod) {
    console.error(
      "ERROR: Could not import core dist modules. Run `pnpm build` in packages/core first.\n" +
      `Tried: ${CORE_DIST}tb-agent-telemetry.js + tb-diagnosis.js`
    );
    process.exit(1);
  }

  const { analyzeTbTrajectory } = telemetryMod;
  const { aggregateTbDiagnoses, renderTbDiagnosisReport } = diagnosisMod;

  // findTrialDirs handles the Harbor layout: <jobsDir>/<timestamp>/<task>__<id>/result.json
  // It also handles the flat layout: <jobsDir>/<task>__<id>/result.json
  const trialDirs = findTrialDirs(jobsDirAbs);

  if (trialDirs.length === 0) {
    console.error(`No task trial directories found under: ${jobsDirAbs}`);
    console.error("Expected Harbor layout: <jobs-dir>/<timestamp>/<task>__<id>/result.json");
    console.error("  (task dirs are identified by the '__' separator in their name)");
    process.exit(1);
  }

  const diagnoses = [];
  const classifications = [];

  for (const trial of trialDirs) {
    const taskId = taskIdFromDirName(trial.name);
    const result = readJsonFile(trial.resultPath);
    const resolved = resolvedFromResult(result);

    const telemetryPath = findTelemetryPath(trial.agentDir);
    const events = telemetryPath ? readJsonlLines(telemetryPath) : [];

    // Validate event shape loosely (must have component + outcome).
    const validEvents = events.filter(
      (e) => e && typeof e.component === "string" && typeof e.outcome === "string"
    );

    // If the events have a different taskId (e.g. from a manual run), rewrite
    // to the canonical taskId derived from the directory so diagnoses align.
    const normalizedEvents = validEvents.map((e) => ({
      ...e,
      taskId
    }));

    const diagnosis = analyzeTbTrajectory(normalizedEvents, resolved);
    // analyzeTbTrajectory derives taskId from the last event; with zero events
    // it uses "". Patch it to the directory-derived taskId.
    const patchedDiagnosis = { ...diagnosis, taskId };

    diagnoses.push(patchedDiagnosis);

    // Classify the failure MODE (turn-cap / wrong-answer / crash / …) + fix lever, fail-soft.
    let classification;
    if (classifierMod?.classifyTbRun) {
      try {
        const signals = extractTbRunSignals(taskId, trial.agentDir, result);
        classification = classifierMod.classifyTbRun(signals, patchedDiagnosis);
        classifications.push(classification);
      } catch {
        // Classifier is best-effort: never break the component report on a signal-extraction error.
      }
    }

    // Progress to stderr so the report on stdout is clean.
    const telemetryNote = telemetryPath
      ? `${validEvents.length} events`
      : "no telemetry (unattributed)";
    const modeNote = classification ? ` — ${classification.mode}` : "";
    process.stderr.write(
      `  [${resolved ? "PASS" : "FAIL"}] ${taskId} — ${telemetryNote}${modeNote}\n`
    );
  }

  if (diagnoses.length === 0) {
    console.error("No diagnoses produced.");
    process.exit(1);
  }

  const aggregate = aggregateTbDiagnoses(diagnoses);
  const report = renderTbDiagnosisReport(aggregate);
  console.log(report);

  // Append the failure-MODE view (what to fix next, by lever) when the classifier is available.
  const modeReport = renderFailureModeReport(classifierMod, classifications);
  if (modeReport) console.log(modeReport);
}

main().catch((err) => {
  console.error("tb-diagnose fatal:", err?.stack ?? String(err));
  process.exit(1);
});

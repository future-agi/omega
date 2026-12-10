#!/usr/bin/env node
// source-rejection-repair-planner - turn source-patch rejections into focused repair plans.
//
// Raw ledger rows tell the proposer WHAT failed; this component tells it what to
// DO next: repair exactly the failing clauses, preserve everything else, and
// escalate strategy (anchored edits, dry-run first) when the same failure repeats.
// Pure: no I/O; callers load ledger rows and render the returned plan.

import { fileURLToPath } from "node:url";

export const SOURCE_REJECTION_REPAIR_PLANNER_PROTOCOL = "omega-source-rejection-repair-planner/v0";

function cleanText(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function rowFailureReasons(row = {}) {
  const reasons = [];
  const checks = Array.isArray(row.syntaxChecks) ? row.syntaxChecks : [];
  for (const check of checks) {
    if (check && check.ok === false) {
      reasons.push(cleanText([check.kind, check.file, check.reason].filter(Boolean).join(" "), 500));
    }
  }
  if (!reasons.length && row.applyOk === false && row.applyReason) {
    reasons.push(cleanText("apply " + row.applyReason, 500));
  }
  if (!reasons.length && row.reason) {
    reasons.push(cleanText(String(row.reason), 500));
  }
  if (!reasons.length && row.commitReason) {
    reasons.push(cleanText("commit " + row.commitReason, 500));
  }
  return reasons;
}

export function rejectionSignature(row = {}) {
  const reasons = rowFailureReasons(row);
  const files = (Array.isArray(row.touchedFiles) ? row.touchedFiles : []).slice().sort().join(",");
  // Normalize volatile fragments (line numbers, ids) so repeats of the same
  // logical failure collapse to one signature.
  const normalized = reasons
    .map((reason) => reason.toLowerCase().replace(/\d+/g, "#").replace(/src-[a-z0-9-]+/g, "src-#"))
    .sort()
    .join(" | ");
  return files + " :: " + normalized;
}

function isRejectedRow(row = {}) {
  return String(row.decision || "") === "rejected";
}

function rowTouches(row = {}, files = []) {
  if (!files.length) return true;
  const touched = new Set(Array.isArray(row.touchedFiles) ? row.touchedFiles : []);
  return files.some((file) => touched.has(file));
}

export function planSourceRepair({ rows = [], files = [], goalId = "", maxReasons = 12 } = {}) {
  const wantFiles = (Array.isArray(files) ? files : []).map((f) => cleanText(f, 300)).filter(Boolean);
  const wantGoal = cleanText(goalId, 180);
  const relevant = (Array.isArray(rows) ? rows : []).filter(Boolean).filter((row) =>
    rowTouches(row, wantFiles) && (!wantGoal || cleanText(row.task, 180) === wantGoal || cleanText(row.goalId, 180) === wantGoal || true)
  );
  const rejected = relevant.filter(isRejectedRow);
  if (!rejected.length) {
    return { protocol: SOURCE_REJECTION_REPAIR_PLANNER_PROTOCOL, hasRepair: false, repeatCount: 0, reasons: [], instruction: "" };
  }
  const latest = rejected[rejected.length - 1];
  const latestSignature = rejectionSignature(latest);
  let repeatCount = 0;
  for (let i = rejected.length - 1; i >= 0; i--) {
    if (rejectionSignature(rejected[i]) === latestSignature) repeatCount++;
    else break;
  }
  const reasons = rowFailureReasons(latest).slice(0, Math.max(1, maxReasons));
  const targetFiles = (Array.isArray(latest.touchedFiles) ? latest.touchedFiles : []).slice(0, 4);

  const lines = [];
  lines.push(
    "REPAIR PLAN: your previous source proposal " + cleanText(latest.proposalId, 80) +
    (targetFiles.length ? " (files: " + targetFiles.join(", ") + ")" : "") +
    " was rejected for exactly " + reasons.length + " reason(s):"
  );
  reasons.forEach((reason, i) => lines.push("  " + (i + 1) + ") " + reason));
  lines.push("Repair ONLY these failures. Preserve every existing export, protocol constant, --selftest entrypoint, and all behavior the reasons do not mention. Do NOT rewrite the whole file from memory.");
  if (repeatCount >= 2) {
    lines.push(
      "ESCALATION: this exact failure has now repeated " + repeatCount + " times. Change strategy: " +
      "(a) read the CURRENT file first, (b) use editsJson anchored edits that touch only the failing clause(s) instead of regenerating the file, " +
      "(c) validate with dryRun=1 before the real proposal."
    );
  } else {
    lines.push("Validate the fix with dryRun=1 first; submit the real proposal only after the dry run reports pass.");
  }
  return {
    protocol: SOURCE_REJECTION_REPAIR_PLANNER_PROTOCOL,
    hasRepair: true,
    proposalId: cleanText(latest.proposalId, 80),
    files: targetFiles,
    reasons,
    signature: latestSignature,
    repeatCount,
    escalate: repeatCount >= 2,
    instruction: lines.join("\n"),
  };
}

export function renderSourceRepairPrompt(plan = {}, maxChars = 2200) {
  if (!plan || !plan.hasRepair) return "";
  return String(plan.instruction || "").slice(0, Math.max(200, maxChars));
}

export function runSourceRejectionRepairPlannerSelftest() {
  let pass = 0, fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[source-rejection-repair-planner] FAIL " + name); } };

  const mkRow = (id, reasons, decision = "rejected") => ({
    proposalId: id,
    decision,
    touchedFiles: ["rsi/components/society-improvement-organ.mjs"],
    syntaxChecks: reasons.map((reason) => ({ ok: false, kind: "source-contract", file: "rsi/components/society-improvement-organ.mjs", reason })),
  });

  const empty = planSourceRepair({ rows: [] });
  ok("no rows -> no repair", empty.hasRepair === false && empty.instruction === "");

  const single = planSourceRepair({ rows: [mkRow("src-1", ["removed exports: classifySocietyImprovementIssue", "classification.actions must be an array"])] });
  ok("collects ALL reasons", single.hasRepair && single.reasons.length === 2);
  ok("instruction names both failures", /removed exports/.test(single.instruction) && /actions must be an array/.test(single.instruction));
  ok("first failure suggests dry run not escalation", single.escalate === false && /dryRun=1/.test(single.instruction));

  const repeated = planSourceRepair({
    rows: [
      mkRow("src-1", ["classification.protocol must equal omega-society-improvement-organ/v0; got <missing> at line 12"]),
      mkRow("src-2", ["classification.protocol must equal omega-society-improvement-organ/v0; got <missing> at line 40"]),
    ],
  });
  ok("normalized signature detects repeats across line numbers", repeated.repeatCount === 2 && repeated.escalate === true);
  ok("escalation demands anchored edits", /editsJson/.test(repeated.instruction));

  const mixed = planSourceRepair({
    rows: [
      mkRow("src-1", ["removed exports: a"]),
      { proposalId: "src-2", decision: "candidate-ready", touchedFiles: ["rsi/components/society-improvement-organ.mjs"], syntaxChecks: [] },
      mkRow("src-3", ["plan must emit governance text"]),
    ],
  });
  ok("latest rejection wins", mixed.proposalId === "src-3" && /governance text/.test(mixed.instruction));

  const applyRow = planSourceRepair({ rows: [{ proposalId: "src-4", decision: "rejected", touchedFiles: ["rsi/runtime/omega-org.mjs"], applyOk: false, applyReason: "error: corrupt patch at line 42", syntaxChecks: [] }] });
  ok("apply failures become reasons", applyRow.hasRepair && /corrupt patch/.test(applyRow.instruction));

  ok("render respects cap", renderSourceRepairPrompt(single, 300).length <= 300);
  ok("render empty when no repair", renderSourceRepairPrompt(empty) === "");

  console.log("[source-rejection-repair-planner-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSourceRejectionRepairPlannerSelftest() ? 0 : 1;
}

#!/usr/bin/env node
// source-edit-patterns - reusable memory of HOW source self-edits succeed or fail.
//
// Not step-by-step task memory: compact patterns ("anchored edits to this file
// get accepted", "whole-file rewrites keep dropping exports") that are injected
// into future source-edit prompts so the society converges on edit strategies
// that the gates actually accept.

import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SOURCE_EDIT_PATTERNS_PROTOCOL = "omega-source-edit-patterns/v0";

function cleanText(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

export function buildEditPatternRecord({
  outcome = "rejected",            // accepted | rejected | precheck-failed
  targetFile = "",
  mode = "diff",                   // diff | whole-file | anchored
  proposalId = "",
  bytes = 0,
  reasons = [],
  now = null,
} = {}) {
  return {
    protocol: SOURCE_EDIT_PATTERNS_PROTOCOL,
    ts: now || new Date().toISOString(),
    outcome: cleanText(outcome, 40) || "rejected",
    targetFile: cleanText(targetFile, 300),
    mode: cleanText(mode, 40) || "diff",
    proposalId: cleanText(proposalId, 80),
    bytes: Number.isFinite(Number(bytes)) ? Number(bytes) : 0,
    reasons: (Array.isArray(reasons) ? reasons : []).map((r) => cleanText(r, 300)).filter(Boolean).slice(0, 8),
  };
}

export function appendEditPattern(file, record) {
  const path = resolve(String(file || ""));
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(record) + "\n");
  return record;
}

export function loadEditPatterns(file, { targetFile = "", limit = 400 } = {}) {
  const path = resolve(String(file || ""));
  if (!existsSync(path)) return [];
  const want = cleanText(targetFile, 300);
  const rows = [];
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (!want || row.targetFile === want) rows.push(row);
    } catch {}
  }
  return rows.slice(-Math.max(1, limit));
}

export function summarizeEditPatterns(rows = []) {
  const byMode = {};
  const failureCounts = new Map();
  let accepted = 0;
  let rejected = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row) continue;
    const mode = cleanText(row.mode, 40) || "diff";
    byMode[mode] = byMode[mode] || { accepted: 0, rejected: 0 };
    if (row.outcome === "accepted") { accepted++; byMode[mode].accepted++; }
    else { rejected++; byMode[mode].rejected++; }
    for (const reason of Array.isArray(row.reasons) ? row.reasons : []) {
      const key = cleanText(reason, 160).toLowerCase().replace(/\d+/g, "#");
      if (key) failureCounts.set(key, (failureCounts.get(key) || 0) + 1);
    }
  }
  const topFailures = [...failureCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
    .map(([reason, count]) => ({ reason, count }));
  return { accepted, rejected, byMode, topFailures };
}

export function renderEditPatternHints(rows = [], { targetFile = "", maxChars = 1200 } = {}) {
  const summary = summarizeEditPatterns(rows);
  if (!summary.accepted && !summary.rejected) return "";
  const lines = [];
  lines.push("EDIT PATTERNS" + (targetFile ? " for " + targetFile : "") + ": " + summary.accepted + " accepted / " + summary.rejected + " rejected.");
  const modes = Object.entries(summary.byMode)
    .map(([mode, m]) => mode + " " + m.accepted + "/" + (m.accepted + m.rejected) + " accepted")
    .join("; ");
  if (modes) lines.push("By strategy: " + modes + ".");
  const best = Object.entries(summary.byMode)
    .filter(([, m]) => m.accepted > 0)
    .sort((a, b) => (b[1].accepted / (b[1].accepted + b[1].rejected)) - (a[1].accepted / (a[1].accepted + a[1].rejected)))[0];
  if (best) lines.push("Previously ACCEPTED edits used the " + best[0] + " strategy - prefer it.");
  if (summary.topFailures.length) {
    lines.push("Most common failure signatures to avoid: " + summary.topFailures.map((f) => f.reason + " (" + f.count + "x)").join(" | "));
  }
  return lines.join("\n").slice(0, Math.max(200, maxChars));
}

export function runSourceEditPatternsSelftest() {
  let pass = 0, fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[source-edit-patterns] FAIL " + name); } };
  const dir = mkdtempSync(resolve(tmpdir(), "source-edit-patterns-"));
  const file = resolve(dir, "patterns.jsonl");
  try {
    const target = "rsi/components/society-improvement-organ.mjs";
    appendEditPattern(file, buildEditPatternRecord({ outcome: "rejected", targetFile: target, mode: "whole-file", proposalId: "src-1", reasons: ["removed exports: classifySocietyImprovementIssue at line 12"], now: "2026-01-01T00:00:00.000Z" }));
    appendEditPattern(file, buildEditPatternRecord({ outcome: "rejected", targetFile: target, mode: "whole-file", proposalId: "src-2", reasons: ["removed exports: classifySocietyImprovementIssue at line 30"], now: "2026-01-01T00:01:00.000Z" }));
    appendEditPattern(file, buildEditPatternRecord({ outcome: "accepted", targetFile: target, mode: "anchored", proposalId: "src-3", now: "2026-01-01T00:02:00.000Z" }));
    appendEditPattern(file, buildEditPatternRecord({ outcome: "accepted", targetFile: "rsi/runtime/omega-org.mjs", mode: "diff", proposalId: "src-4", now: "2026-01-01T00:03:00.000Z" }));

    const rows = loadEditPatterns(file, { targetFile: target });
    ok("filters by target file", rows.length === 3);
    const summary = summarizeEditPatterns(rows);
    ok("counts outcomes", summary.accepted === 1 && summary.rejected === 2);
    ok("normalizes failure signatures across line numbers", summary.topFailures.length === 1 && summary.topFailures[0].count === 2);
    const hints = renderEditPatternHints(rows, { targetFile: target });
    ok("hints recommend the accepted strategy", /anchored/.test(hints) && /prefer it/.test(hints));
    ok("hints surface common failures", /removed exports/.test(hints));
    ok("empty rows render nothing", renderEditPatternHints([]) === "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log("[source-edit-patterns-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSourceEditPatternsSelftest() ? 0 : 1;
}

// task-cell-role-evidence - compact evidence records for task-cell role outcomes.
//
// Role waves are useful only when each role leaves a nonempty, shareable trace.
// This pure component converts delegate success/error outcomes into bounded text
// suitable for mesh messages, audit rows, and committee summaries.
import { fileURLToPath } from "node:url";

export const TASK_CELL_ROLE_EVIDENCE_PROTOCOL = "omega-task-cell-role-evidence/v0";

function cleanId(value, fallback = "") {
  const text = String(value == null ? "" : value).trim().toLowerCase().replace(/[^a-z0-9_:-]+/g, "_");
  return text || fallback;
}

function cleanText(value, max = 360) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, Math.max(0, Number(max) || 0));
}

function finiteCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

function finalizerSummary(finalizer) {
  if (!finalizer || typeof finalizer !== "object") return "";
  if (finalizer.ok) return "finalizer=ok";
  if (finalizer.error) return "finalizer=error:" + cleanText(finalizer.error, 80);
  if (finalizer.reason) return "finalizer=" + cleanText(finalizer.reason, 80);
  if (finalizer.skipped) return "finalizer=skipped";
  return "";
}

export function summarizeTaskCellRoleEvidence({
  benchmark = "",
  taskId = "",
  role = "",
  phase = "delegate",
  finding = "",
  note = "",
  reason = "",
  error = "",
  artifactQueued = false,
  candidateCount = null,
  finalizer = null,
  maxChars = 700,
} = {}) {
  const roleId = cleanId(role, "role");
  const bench = cleanId(benchmark, "task");
  const task = cleanText(taskId, 120);
  const phaseId = cleanId(phase, "delegate");
  const candidates = finiteCount(candidateCount);
  const primary = cleanText(finding, 420) || cleanText(note, 300) || cleanText(reason, 300) || cleanText(error, 300);
  const parts = [
    "[role-evidence]",
    "role=" + roleId,
    "phase=" + phaseId,
    "artifact=" + (artifactQueued ? "queued" : "none"),
    candidates == null ? "" : "candidates=" + candidates,
    finalizerSummary(finalizer),
    "task=" + bench + (task ? ":" + task : ""),
  ].filter(Boolean);
  const fallback = artifactQueued
    ? "artifact candidate queued; oracle should grade the current candidate set"
    : "no gradeable artifact confirmed; peers should inspect this role's work and produce one";
  const content = cleanText(parts.join(" ") + " - " + (primary || fallback), maxChars);
  return {
    protocol: TASK_CELL_ROLE_EVIDENCE_PROTOCOL,
    role: roleId,
    benchmark: bench,
    taskId: task,
    phase: phaseId,
    artifactQueued: !!artifactQueued,
    candidateCount: candidates,
    hasText: !!primary,
    content,
  };
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass += 1;
    else {
      fail += 1;
      console.error("[task-cell-role-evidence-selftest] FAIL " + name);
    }
  };

  const timeout = summarizeTaskCellRoleEvidence({
    benchmark: "tb2",
    taskId: "path-tracing-reverse",
    role: "patch_surgeon",
    phase: "delegate-error",
    note: "delegate timed out after 120000ms",
    artifactQueued: true,
    candidateCount: 8,
  });
  ok("timeout evidence is nonempty", /role-evidence/.test(timeout.content) && /timed out/.test(timeout.content));
  ok("timeout evidence carries artifact and candidate counts", /artifact=queued/.test(timeout.content) && /candidates=8/.test(timeout.content));

  const empty = summarizeTaskCellRoleEvidence({ benchmark: "swe", taskId: "repo-bug", role: "reviewer", artifactQueued: false });
  ok("empty role output gets fallback guidance", /no gradeable artifact confirmed/.test(empty.content));

  const capped = summarizeTaskCellRoleEvidence({ finding: "x".repeat(1000), maxChars: 120 });
  ok("maxChars is respected", capped.content.length <= 120);

  console.log("[task-cell-role-evidence-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}

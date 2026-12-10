// task-cell-evidence-quality - classify task-cell role evidence strength.
//
// Scheduling, mesh traffic, and oracle-visible fallback candidates are useful,
// but they are not the same as roles completing real work. This component keeps
// that distinction reusable across reports, gates, and future society organs.
import { fileURLToPath } from "node:url";

export const TASK_CELL_EVIDENCE_QUALITY_PROTOCOL = "omega-task-cell-evidence-quality/v0";

function cleanTask(value) {
  return String(value == null ? "" : value).replace(/^(tb2|swe|arc):/, "");
}

function cleanBench(value) {
  return String(value == null ? "" : value).trim().toLowerCase();
}

function parseTime(ts) {
  const n = Date.parse(String(ts || ""));
  return Number.isFinite(n) ? n : 0;
}

function phaseOf(row) {
  const content = String(row && row.content || "");
  const match = content.match(/phase=([a-z0-9_-]+)/i);
  return match ? match[1].toLowerCase() : "";
}

export function classifyTaskCellRoleEvidence(rows = [], {
  benchmark = "",
  task = "",
  beforeTs = "",
  windowMs = 10 * 60 * 1000,
} = {}) {
  const bench = cleanBench(benchmark);
  const taskId = cleanTask(task);
  const before = parseTime(beforeTs);
  const after = before ? before - Math.max(0, Number(windowMs) || 0) : 0;
  const evidence = (Array.isArray(rows) ? rows : []).filter((row) => {
    if (String(row && row.kind || "") !== "cell-role-evidence") return false;
    if (bench && cleanBench(row.benchmark) !== bench) return false;
    if (taskId && cleanTask(row.task || row.taskId) !== taskId) return false;
    const t = parseTime(row.ts);
    return !before || (t > 0 && t >= after && t <= before);
  });

  const roles = new Set();
  let timeout = 0;
  let complete = 0;
  let fallback = 0;
  let finalized = 0;
  let artifactQueued = 0;
  for (const row of evidence) {
    const role = String(row.role || "").trim();
    if (role) roles.add(role);
    const phase = phaseOf(row);
    const content = String(row.content || "");
    const queued = row.artifactQueued === true || /artifact=queued/i.test(String(row.content || ""));
    const finalizerOk = /finalizer=ok/i.test(content);
    const timeoutPhase = phase === "delegate-error" || phase === "delegate-soft-finalize";
    if (queued) artifactQueued += 1;
    if (timeoutPhase) timeout += 1;
    if (phase === "delegate-complete") complete += 1;
    if (timeoutPhase && finalizerOk) finalized += 1;
    if (timeoutPhase && queued && !finalizerOk) fallback += 1;
  }

  const total = roles.size || evidence.length;
  const quality = total >= 8 && timeout >= total && complete === 0
    ? (finalized > 0 ? "timeout-finalized-artifact" : "timeout-fallback-only")
    : finalized > 0
    ? "partial-timeout-finalized-artifact"
    : complete > 0
    ? "role-completion-evidence"
    : timeout > 0
    ? "partial-timeout-fallback"
    : total > 0
    ? "role-evidence"
    : "none";

  return {
    protocol: TASK_CELL_EVIDENCE_QUALITY_PROTOCOL,
    benchmark: bench,
    task: taskId,
    total,
    timeout,
    complete,
    fallback,
    finalized,
    artifactQueued,
    quality,
  };
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass += 1;
    else {
      fail += 1;
      console.error("[task-cell-evidence-quality-selftest] FAIL " + name);
    }
  };

  const ts = "2026-07-05T04:48:35.000Z";
  const timeoutRows = Array.from({ length: 8 }, (_, i) => ({
    ts: "2026-07-05T04:48:2" + String(i) + ".000Z",
    kind: "cell-role-evidence",
    benchmark: "tb2",
    task: "filter-js-from-html",
    role: "role_" + String(i + 1),
    artifactQueued: true,
    content: "[role-evidence] phase=delegate-error artifact=queued",
  }));
  const timeout = classifyTaskCellRoleEvidence(timeoutRows, { benchmark: "tb2", task: "filter-js-from-html", beforeTs: ts });
  ok("timeout-only team is classified", timeout.quality === "timeout-fallback-only" && timeout.timeout === 8 && timeout.complete === 0);

  const finalized = classifyTaskCellRoleEvidence(timeoutRows.map((row, i) => ({
    ...row,
    content: i === 0 ? "[role-evidence] phase=delegate-error artifact=queued finalizer=ok" : row.content,
  })), { benchmark: "tb2", task: "filter-js-from-html", beforeTs: ts });
  ok("timeout finalizer upgrades timeout quality", finalized.quality === "timeout-finalized-artifact" && finalized.finalized === 1);

  const softFinalized = classifyTaskCellRoleEvidence(timeoutRows.map((row) => ({
    ...row,
    content: "[role-evidence] phase=delegate-soft-finalize artifact=queued finalizer=ok",
  })), { benchmark: "tb2", task: "filter-js-from-html", beforeTs: ts });
  ok("soft-finalize timeout counts as finalized timeout", softFinalized.quality === "timeout-finalized-artifact" && softFinalized.timeout === 8 && softFinalized.finalized === 8);

  const mixed = classifyTaskCellRoleEvidence([
    ...timeoutRows.slice(0, 2),
    { ts, kind: "cell-role-evidence", benchmark: "tb2", task: "filter-js-from-html", role: "patch_surgeon", artifactQueued: true, content: "[role-evidence] phase=delegate-complete artifact=queued" },
  ], { benchmark: "tb2", task: "filter-js-from-html", beforeTs: ts });
  ok("delegate completion upgrades quality", mixed.quality === "role-completion-evidence" && mixed.complete === 1);

  const none = classifyTaskCellRoleEvidence([], { benchmark: "swe", task: "x", beforeTs: ts });
  ok("empty evidence is explicit", none.quality === "none" && none.total === 0);

  console.log("[task-cell-evidence-quality-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}

#!/usr/bin/env node
// tool-use-pressure - turn real forge/ledger evidence into a compact society prompt.
//
// This does not forge tools. It observes whether the society is actually using
// the available forge/search/repair lane and emits a small pressure signal when
// useful tool creation or reuse is absent.

import { fileURLToPath } from "node:url";

export const TOOL_USE_PRESSURE_PROTOCOL = "omega-tool-use-pressure/v0";

function cleanText(value, max = 400) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (value && Array.isArray(value.records)) return value.records;
  if (value && Array.isArray(value.tools)) return value.tools;
  if (value && typeof value === "object") return Object.values(value).filter((row) => row && typeof row === "object");
  return [];
}

function forgedCount(value) {
  if (Array.isArray(value)) return value.length;
  return Math.max(0, Number(value) || 0);
}

function rowBenchmark(row = {}) {
  return cleanText(row.benchmark || row.bench, 80);
}

function rowTaskId(row = {}) {
  return cleanText(row.task || row.taskId || row.id || row.name || row.slug, 180);
}

function rowSolved(row = {}) {
  if (row.solved === true || row.ok === true) return true;
  return String(row.status || "").toLowerCase() === "pass";
}

function rowFailed(row = {}) {
  if (row.solved === false && row.oracle && row.oracle !== "skip") return true;
  return String(row.status || "").toLowerCase() === "fail";
}

function isUsefulToolRecord(row = {}) {
  const name = cleanText(row.name, 160).toLowerCase();
  if (!name || row.retired === true) return false;
  if (/^(dummy|placeholder|test|fixture)(_|$)/.test(name) || name === "dummy_tool") return false;
  return true;
}

export function buildToolUsePressure(input = {}) {
  const benchmark = cleanText(input.benchmark || input.task?.benchmark, 80);
  const taskId = cleanText(input.taskId || input.task?.id || input.task?.taskId || input.task?.name, 180);
  const window = Math.max(1, Number(input.window) || 80);
  const heavy = benchmark === "tb2" || benchmark === "swe";
  const ledgerRows = asArray(input.ledgerRows);
  const roomRows = asArray(input.roomRows);
  const rows = [...ledgerRows, ...roomRows]
    .filter((row) => !benchmark || rowBenchmark(row) === benchmark)
    .slice(-window);
  const sameTaskRows = rows.filter((row) => taskId && rowTaskId(row) === taskId);
  const passRows = rows.filter(rowSolved);
  const failRows = rows.filter(rowFailed);
  const forgedRows = rows.filter((row) => forgedCount(row.forged) > 0);
  const forgedPassRows = passRows.filter((row) => forgedCount(row.forged) > 0);
  const sameTaskFails = sameTaskRows.filter(rowFailed);
  const forgedTools = asArray(input.forgedTools);
  const usefulTools = forgedTools.filter(isUsefulToolRecord);
  const repairCandidates = forgedTools.filter((row) => row && row.repairCandidate && row.retired !== true);
  const healthRows = asArray(input.toolHealth);
  const healthCalls = healthRows.reduce((sum, row) => sum + (Number(row.calls) || 0), 0);

  const reasons = [];
  if (heavy && passRows.length >= 3 && forgedPassRows.length === 0) {
    reasons.push("recent " + benchmark + " passes used 0 forged tools, so wins are not compounding into reusable capability");
  }
  if (heavy && failRows.length >= 3 && forgedRows.length === 0) {
    reasons.push("recent " + benchmark + " failures also used 0 forged tools, so repeated gaps are not being explored through the forge lane");
  }
  if (heavy && sameTaskFails.length >= 2 && sameTaskRows.every((row) => forgedCount(row.forged) === 0)) {
    reasons.push("this task has repeated failed/walled attempts with no forged-tool use");
  }
  if (usefulTools.length === 0) {
    reasons.push("durable forged archive has no non-placeholder reusable tool records");
  }
  if (repairCandidates.length > 0) {
    reasons.push("there are repairCandidate forged tools that should be avoided or repaired with improve_tool");
  }

  const active = reasons.length > 0;
  const severity = sameTaskFails.length >= 2 || usefulTools.length === 0 ? "high" : active ? "medium" : "none";
  const metrics = {
    rows: rows.length,
    passRows: passRows.length,
    failRows: failRows.length,
    forgedRows: forgedRows.length,
    forgedPassRows: forgedPassRows.length,
    sameTaskRows: sameTaskRows.length,
    sameTaskFails: sameTaskFails.length,
    forgedTools: forgedTools.length,
    usefulTools: usefulTools.length,
    repairCandidates: repairCandidates.length,
    healthRows: healthRows.length,
    healthCalls,
  };

  const prompt = active ? [
    "TOOL USE PRESSURE (" + TOOL_USE_PRESSURE_PROTOCOL + "):",
    "- Evidence: benchmark=" + (benchmark || "?") + ", task=" + (taskId || "?") + ", recentRows=" + metrics.rows + ", passes=" + metrics.passRows + ", fails=" + metrics.failRows + ", forgedRows=" + metrics.forgedRows + ", forgedPassRows=" + metrics.forgedPassRows + ", usefulForgedTools=" + metrics.usefulTools + ", repairCandidates=" + metrics.repairCandidates + ".",
    "- Action: before writing another one-off solution, call search_tools for a reusable capability. If none fits and the work has a reusable pure subroutine, call forge_tool with a parameterized capability and self-testable reason.",
    "- Repair: if a discovered or listed forged tool is unhealthy, call improve_tool rather than repeating it.",
    "- Guardrail: do not forge task-answer tools, hidden-oracle probes, filesystem/network readers, or benchmark-specific shortcuts; tools must be reusable input-to-output helpers.",
    "- Goal: make future cells better, not only the current answer.",
    "Reasons: " + reasons.join("; "),
  ].join("\n") : "";

  return {
    protocol: TOOL_USE_PRESSURE_PROTOCOL,
    active,
    severity,
    benchmark,
    task: taskId,
    metrics,
    reasons,
    prompt,
  };
}

export function toolUsePressureAuditRow(input = {}) {
  const pressure = input.pressure && input.pressure.protocol === TOOL_USE_PRESSURE_PROTOCOL
    ? input.pressure
    : buildToolUsePressure(input);
  return {
    ts: input.ts || new Date().toISOString(),
    kind: "tool-use-pressure",
    protocol: TOOL_USE_PRESSURE_PROTOCOL,
    benchmark: pressure.benchmark,
    task: pressure.task,
    member: cleanText(input.member, 80),
    active: pressure.active,
    severity: pressure.severity,
    reasons: pressure.reasons.slice(0, 8),
    ...pressure.metrics,
  };
}

export function renderToolUsePressurePrompt(pressure) {
  return pressure && pressure.active ? pressure.prompt : "";
}

export function runToolUsePressureSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, condition) => {
    if (condition) pass += 1;
    else {
      fail += 1;
      console.error("[tool-use-pressure-selftest] FAIL " + name);
    }
  };

  const starved = buildToolUsePressure({
    benchmark: "tb2",
    task: { id: "hard" },
    ledgerRows: [
      { benchmark: "tb2", task: "a", solved: true, oracle: "pass", forged: [] },
      { benchmark: "tb2", task: "b", solved: true, oracle: "pass", forged: [] },
      { benchmark: "tb2", task: "c", solved: true, oracle: "pass", forged: [] },
      { benchmark: "tb2", task: "hard", solved: false, oracle: "fail", forged: [] },
      { benchmark: "tb2", task: "hard", solved: false, oracle: "fail", forged: [] },
    ],
    forgedTools: [{ name: "dummy_tool" }],
    toolHealth: [{ name: "web_fetch", calls: 3 }],
  });
  ok("tool-starved heavy bench activates", starved.active === true && starved.severity === "high");
  ok("prompt names search/forge/repair tools", /search_tools/.test(starved.prompt) && /forge_tool/.test(starved.prompt) && /improve_tool/.test(starved.prompt));

  const healthy = buildToolUsePressure({
    benchmark: "tb2",
    ledgerRows: [
      { benchmark: "tb2", task: "a", solved: true, oracle: "pass", forged: ["json_table_normalizer"] },
      { benchmark: "tb2", task: "b", solved: true, oracle: "pass", forged: ["json_table_normalizer"] },
    ],
    forgedTools: [{ name: "json_table_normalizer" }],
    toolHealth: [{ name: "json_table_normalizer", calls: 5 }],
  });
  ok("existing useful forge use can stay quiet", healthy.active === false);

  const repair = buildToolUsePressure({
    benchmark: "swe",
    forgedTools: [{ name: "repo_patch_probe", repairCandidate: true }],
  });
  ok("repair candidates activate improve pressure", repair.active === true && /improve_tool/.test(repair.prompt));

  const row = toolUsePressureAuditRow({ pressure: starved, member: "lead", ts: "2026-01-01T00:00:00.000Z" });
  ok("audit row carries metrics", row.kind === "tool-use-pressure" && row.forgedPassRows === 0 && row.member === "lead");

  console.log("[tool-use-pressure-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--selftest")) {
  process.exitCode = runToolUsePressureSelftest() ? 0 : 1;
}

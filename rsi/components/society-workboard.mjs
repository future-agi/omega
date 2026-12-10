// society-workboard — same-society multi-task ecology for RSI.
//
// This is deliberately pure. The runtime decides how to execute each active cell.
// Today omega-org is task-stateful, so the safe execution mode is cooperative:
// several benchmark tasks are visible as one active workboard, but each cell is
// still certified with its own clean oracle state.

export const SOCIETY_WORKBOARD_PROTOCOL = "omega-society-workboard/v0";

function envValue(env, key) {
  return env && Object.prototype.hasOwnProperty.call(env, key) ? env[key] : undefined;
}

function clampInt(n, min, max) {
  const x = Math.floor(Number(n));
  if (!Number.isFinite(x)) return min;
  return Math.max(min, Math.min(max, x));
}

export function taskRefOf(item) {
  const benchmark = String((item && item.benchmark) || "").toLowerCase();
  const id = item && item.id
    ? String(item.id)
    : (item && item._file ? String(item._file).replace(/\.json$/i, "") : "");
  return {
    benchmark: benchmark || "unknown",
    id: id || "unknown",
    key: (benchmark || "unknown") + ":" + (id || "unknown"),
  };
}

export function planSocietyWorkboard({
  matrixV2 = false,
  benchmark = "",
  populationSlots = 1,
  lineageCount = 0,
  env = process.env,
} = {}) {
  const bench = String(benchmark || "").toLowerCase();
  if (envValue(env, "OMEGA_ORG_SOCIETY_WORKBOARD") === "0") {
    return { enabled: false, reason: "disabled by OMEGA_ORG_SOCIETY_WORKBOARD=0", width: 1, mode: "off" };
  }
  if (!matrixV2) return { enabled: false, reason: "matrix-v2 disabled", width: 1, mode: "off" };
  const allow = String(envValue(env, "OMEGA_ORG_WORKBOARD_BENCHMARKS") || "").toLowerCase()
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  if (bench && allow.length && !allow.includes("all") && !allow.includes(bench)) {
    return { enabled: false, reason: "benchmark not in OMEGA_ORG_WORKBOARD_BENCHMARKS", width: 1, mode: "off" };
  }

  const naturalWidth = Math.max(2, Number(lineageCount) || Number(populationSlots) || 2);
  const requested = envValue(env, "OMEGA_ORG_WORKBOARD_WIDTH");
  const cap = clampInt(envValue(env, "OMEGA_ORG_WORKBOARD_MAX") || 6, 1, 24);
  const width = clampInt(requested == null || requested === "" ? naturalWidth : requested, 1, cap);
  if (width <= 1) return { enabled: false, reason: "width <= 1", width: 1, mode: "off" };

  return {
    enabled: true,
    reason: "same-society cooperative multi-task workboard",
    width,
    mode: "cooperative-epoch",
  };
}

export function buildSocietyWorkboard({
  queue = [],
  index = 0,
  width = 3,
  passNum = 0,
  generation = 0,
  lineageCount = 0,
  populationSlots = 1,
  priorResults = [],
} = {}) {
  const start = clampInt(index, 0, Math.max(0, queue.length));
  const w = clampInt(width, 1, Math.max(1, queue.length || width || 1));
  const active = queue.slice(start, start + w).map(taskRefOf);
  return {
    protocol: SOCIETY_WORKBOARD_PROTOCOL,
    mode: "cooperative-epoch",
    passNum: Number(passNum) || 0,
    generation: Number(generation) || 0,
    width: w,
    index: start,
    lineageCount: Math.max(0, Number(lineageCount) || 0),
    populationSlots: Math.max(1, Number(populationSlots) || 1),
    active,
    activeKeys: active.map((t) => t.key),
    priorResults: (priorResults || []).slice(-8).map((r) => ({
      key: String(r && r.key || ""),
      oracle: String(r && r.oracle || "unknown"),
      membersWorked: Number(r && r.membersWorked) || 0,
      candidates: Number(r && r.candidates) || 0,
      lesson: String(r && r.lesson || "").slice(0, 240),
    })),
  };
}

export function appendWorkboardResult(priorResults = [], task, round = {}) {
  const ref = taskRefOf(task);
  const oracle = round && round.oracle
    ? (round.oracle.ok ? "pass" : (round.oracle.skipped ? "skip" : "fail"))
    : "unknown";
  const lesson = String(round && round.oracle && round.oracle.reason || "").replace(/\s+/g, " ").slice(0, 240);
  return (priorResults || []).concat([{
    key: ref.key,
    oracle,
    membersWorked: Number(round && round.membersWorked) || 0,
    candidates: Number(round && round.candidates) || 0,
    lesson,
  }]).slice(-12);
}

export function renderSocietyWorkboardPrompt(board, currentTask) {
  if (!board || !Array.isArray(board.active) || board.active.length <= 1) return "";
  const current = taskRefOf(currentTask);
  const active = board.active.map((t) => {
    const mark = t.key === current.key ? "CURRENT" : "peer";
    return "- " + mark + " " + t.key;
  }).join("\n");
  const results = (board.priorResults || []).length
    ? "\nRecent cells from this same society epoch:\n" + board.priorResults.map((r) => "- " + r.key + " -> " + r.oracle + (r.lesson ? ": " + r.lesson : "")).join("\n")
    : "";
  return "\n\nSAME-SOCIETY WORKBOARD:\n" +
    "You are not an isolated one-off solver. This society is working an active ecology of gradeable task cells in one process: " +
    board.activeKeys.join(", ") + ". Cross-learn reusable methods, tools, primitives, and failure lessons across cells, " +
    "but never copy an answer between tasks; each cell must earn its own independent oracle/certification evidence.\n" +
    "Active cells:\n" + active + results;
}

function runSelftest() {
  let pass = 0, fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("FAIL — " + name); } };
  ok("taskRefOf arc file", taskRefOf({ benchmark: "arc", _file: "abc.json" }).key === "arc:abc");
  ok("disabled by env", planSocietyWorkboard({ matrixV2: true, benchmark: "arc", env: { OMEGA_ORG_SOCIETY_WORKBOARD: "0" } }).enabled === false);
  ok("requires matrix v2", planSocietyWorkboard({ matrixV2: false, benchmark: "arc", env: {} }).enabled === false);
  ok("arc enabled with multiple lineages", planSocietyWorkboard({ matrixV2: true, benchmark: "arc", lineageCount: 3, env: {} }).width === 3);
  ok("tb2 enabled as benchmark profile", planSocietyWorkboard({ matrixV2: true, benchmark: "tb2", lineageCount: 3, env: {} }).width === 3);
  ok("optional allowlist gates benchmark", planSocietyWorkboard({ matrixV2: true, benchmark: "finance", lineageCount: 3, env: { OMEGA_ORG_WORKBOARD_BENCHMARKS: "arc,tb2" } }).enabled === false);
  ok("width override capped", planSocietyWorkboard({ matrixV2: true, benchmark: "arc", lineageCount: 3, env: { OMEGA_ORG_WORKBOARD_WIDTH: "99", OMEGA_ORG_WORKBOARD_MAX: "5" } }).width === 5);
  const board = buildSocietyWorkboard({ queue: [{ benchmark: "arc", _file: "a.json" }, { benchmark: "tb2", id: "b" }, { benchmark: "gaia", id: "c" }], index: 1, width: 2 });
  ok("build mixed active window", board.activeKeys.join(",") === "tb2:b,gaia:c");
  ok("prompt marks current", renderSocietyWorkboardPrompt(board, { benchmark: "tb2", id: "b" }).includes("CURRENT tb2:b"));
  ok("prompt is benchmark-neutral", !/ARC WORKBOARD/.test(renderSocietyWorkboardPrompt(board, { benchmark: "tb2", id: "b" })));
  const res = appendWorkboardResult([], { benchmark: "arc", id: "b" }, { oracle: { ok: false, reason: "no candidate" }, membersWorked: 2, candidates: 0 });
  ok("result row records fail", res[0].oracle === "fail" && res[0].key === "arc:b");
  console.log("[society-workboard-selftest] " + pass + " pass / " + fail + " fail");
  if (fail) process.exit(1);
}

if (process.argv.includes("--selftest")) runSelftest();

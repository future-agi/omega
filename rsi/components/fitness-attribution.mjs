// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// fitness-attribution — credit each EXECUTED win/loss to the agent-BRANCH (genome) that produced it (RSI item A9).
//
// THE GAP THIS CLOSES: the shared brain keys wins by TASK, not by lineage, so promote-on-proof (population.restage)
// had no fitness signal — "fitness notes carry no measured fitness". This component is the missing producer: the
// runner stamps each executed grade with its genome id (OMEGA_MATRIX_AGENT_ID), appends an attribution row, and the
// matrix aggregates rows → { agentId: {successes, trials} } that restagePopulationAgents consumes.
//
// PURE domain logic (no I/O): the runner owns the append (one line per executed grade), the matrix owns the read.
//
// MEASUREMENT INTEGRITY (owner B5: "the numbers are not counted multiple time / duplicate on the same run"):
// aggregation DEDUPES by (agentId, benchmark, task) keeping the LAST verdict, so a genome re-attempting the same task
// counts once — recall replays and retries cannot inflate fitness. Counting raw rows is opt-in (dedupe:false).
//
// RESEARCH: credit assignment (the structural-credit-assignment problem — attribute a population-level outcome to the
// unit that caused it; Minsky 1961) done HONESTLY by execution, not opinion; de-duplication = unbiased estimation of
// a Bernoulli success rate over UNIQUE trials (counting correlated retries double-counts and biases the estimate).
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
import { fileURLToPath } from "node:url";
import { DEFAULT_SOCIETY_MEMBER_ORDER, lineageForMember, normalizeMemberId, parseLineageRosterJson } from "./lineage-society.mjs";

// PURE: one normalized attribution row for an executed grade. `ok` must be a real executed verdict (not opinion).
export function attributionRow({ agentId, benchmark = null, task = null, ok, by = null, ts = null, credit = null } = {}) {
  return {
    kind: "fitness-attribution",
    agentId: agentId != null ? String(agentId) : "",
    benchmark: benchmark != null ? String(benchmark) : "",
    task: task != null ? String(task) : "",
    ok: !!ok,
    by: by != null ? String(by) : null,
    ts: ts != null ? String(ts) : null,
    ...(credit != null ? { credit: String(credit) } : {}),
  };
}

function uniqueNonEmpty(values) {
  const out = [];
  const seen = new Set();
  for (const v of values || []) {
    const s = String(v || "").trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function normalizedKnownMembers(memberOrder = DEFAULT_SOCIETY_MEMBER_ORDER, workedAssignees = []) {
  const out = new Set();
  for (const m of [...(memberOrder || []), ...(workedAssignees || []), ...DEFAULT_SOCIETY_MEMBER_ORDER]) {
    const n = normalizeMemberId(m);
    if (n && n !== "member") out.add(n);
  }
  return out;
}

function lineageAgentId(roster, member, memberOrder) {
  const line = lineageForMember(roster, member, { memberOrder });
  return line && line.agentId ? String(line.agentId) : "";
}

// PURE: resolve which genome(s) should receive an executed verdict.
//
// Important invariant: a missing producer (`by == null`) must never be hashed into an arbitrary lineage. If a
// no-producer verdict happened after multiple members actually worked, it is team evidence and is credited to the
// distinct worked lineages. If there is no lineage roster, a single process-level matrix agent can still receive it.
export function resolveFitnessCredit({
  by = null,
  workedAssignees = [],
  matrixAgentId = "",
  lineageRoster = [],
  memberOrder = DEFAULT_SOCIETY_MEMBER_ORDER,
} = {}) {
  const roster = parseLineageRosterJson(lineageRoster);
  const order = uniqueNonEmpty([...(memberOrder || []), ...(workedAssignees || [])]).map(normalizeMemberId);
  const known = normalizedKnownMembers(order, workedAssignees);
  const processAgent = matrixAgentId ? String(matrixAgentId) : "";
  const rawBy = by != null ? String(by).trim() : "";

  if (rawBy) {
    const member = normalizeMemberId(rawBy);
    if (roster.length && known.has(member)) {
      const agentId = lineageAgentId(roster, member, order);
      return agentId ? { agentIds: [agentId], credit: "explicit-member", by: rawBy, member } : { agentIds: [], credit: "explicit-unmapped", by: rawBy, member };
    }
    if (!roster.length && processAgent) return { agentIds: [processAgent], credit: "explicit-process-agent", by: rawBy, member };
    return { agentIds: [], credit: "explicit-unmapped", by: rawBy, member };
  }

  if (roster.length) {
    const agents = uniqueNonEmpty((workedAssignees || [])
      .map((m) => normalizeMemberId(m))
      .filter((m) => m && m !== "member")
      .map((m) => lineageAgentId(roster, m, order)));
    if (agents.length) return { agentIds: agents, credit: "worked-lineage-set", by: null, member: null };
  }

  if (processAgent) return { agentIds: [processAgent], credit: "process-agent", by: null, member: null };
  return { agentIds: [], credit: "unattributed", by: null, member: null };
}

export function attributionRowsForOutcome({
  task = null,
  ok = false,
  by = null,
  ts = null,
  workedAssignees = [],
  matrixAgentId = "",
  lineageRoster = [],
  memberOrder = DEFAULT_SOCIETY_MEMBER_ORDER,
} = {}) {
  const credit = resolveFitnessCredit({ by, workedAssignees, matrixAgentId, lineageRoster, memberOrder });
  return credit.agentIds.map((agentId) => attributionRow({
    agentId,
    benchmark: task && task.benchmark,
    task: task && task.id,
    ok: !!ok,
    by,
    ts,
    credit: credit.credit,
  }));
}

const dedupeKey = (r) => String(r.agentId) + "|" + String(r.benchmark) + "|" + String(r.task);

// PURE: aggregate attribution rows → { [agentId]: { successes, trials, tasks } }. By default DEDUPES by
// (agentId, benchmark, task) keeping the last verdict (measurement integrity). Rows with an empty agentId are
// skipped (un-attributed — e.g. a team that ran the global runner, not a genome). Pure.
export function aggregateFitness(rows, { dedupe = true } = {}) {
  const list = (rows || []).filter((r) => r && r.agentId);
  let effective = list;
  if (dedupe) {
    const last = new Map();
    for (const r of list) last.set(dedupeKey(r), r); // last write wins
    effective = [...last.values()];
  }
  const out = {};
  for (const r of effective) {
    const a = (out[r.agentId] = out[r.agentId] || { successes: 0, trials: 0, tasks: 0 });
    a.trials += 1;
    a.tasks += 1;
    if (r.ok) a.successes += 1;
  }
  return out;
}

// PURE convenience: parse a jsonl blob of rows → aggregate. (The matrix reads the ledger file and passes its text.)
export function aggregateFitnessJsonl(text, opts = {}) {
  const rows = String(text || "")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .filter((r) => r && r.kind === "fitness-attribution");
  return aggregateFitness(rows, opts);
}

export function runFitnessAttributionSelftest() {
  let pass = 0, fail = 0; const log = [];
  const ok = (name, cond) => { if (cond) { pass++; log.push("  ✓ " + name); } else { fail++; log.push("  ✗ " + name); } };

  const rows = [
    attributionRow({ agentId: "agent-gaia-deep-000", benchmark: "gaia", task: "t1", ok: true }),
    attributionRow({ agentId: "agent-gaia-deep-000", benchmark: "gaia", task: "t2", ok: false }),
    attributionRow({ agentId: "agent-gaia-deep-000", benchmark: "gaia", task: "t2", ok: true }),  // retry of t2 -> solved
    attributionRow({ agentId: "agent-gaia-broad-000", benchmark: "gaia", task: "t1", ok: false }),
    attributionRow({ agentId: "", benchmark: "gaia", task: "t9", ok: true }),                     // un-attributed -> skip
  ];
  const agg = aggregateFitness(rows);
  ok("row: normalizes ok to boolean", attributionRow({ agentId: "x", ok: 1 }).ok === true);
  ok("aggregate: dedupes retries (deep t1+t2 = 2 trials, 2 successes)", agg["agent-gaia-deep-000"].trials === 2 && agg["agent-gaia-deep-000"].successes === 2);
  ok("aggregate: last verdict wins (t2 false->true => success)", agg["agent-gaia-deep-000"].successes === 2);
  ok("aggregate: loser counted (broad 0/1)", agg["agent-gaia-broad-000"].successes === 0 && agg["agent-gaia-broad-000"].trials === 1);
  ok("aggregate: un-attributed (empty agentId) skipped", !("" in agg) && Object.keys(agg).length === 2);
  const raw = aggregateFitness(rows, { dedupe: false });
  ok("aggregate: dedupe:false counts every row (deep 3 trials)", raw["agent-gaia-deep-000"].trials === 3);
  const jsonl = rows.map((r) => JSON.stringify(r)).join("\n");
  ok("aggregateFitnessJsonl: parses + aggregates", aggregateFitnessJsonl(jsonl)["agent-gaia-deep-000"].trials === 2);
  ok("aggregate: empty input -> {}", Object.keys(aggregateFitness([])).length === 0);

  const roster = [
    { slotId: 0, agentId: "agent-arc-deep-000" },
    { slotId: 1, agentId: "agent-arc-broad-000" },
    { slotId: 2, agentId: "agent-arc-frugal-000" },
  ];
  const explicit = resolveFitnessCredit({ by: "analyst:run_python", lineageRoster: roster });
  ok("credit: explicit known member maps to its lineage", explicit.agentIds[0] === "agent-arc-broad-000" && explicit.credit === "explicit-member");
  const worked = resolveFitnessCredit({ by: null, workedAssignees: ["lead", "engineer"], lineageRoster: roster });
  ok("credit: missing producer distributes to worked lineages", worked.agentIds.join(",") === "agent-arc-deep-000,agent-arc-frugal-000" && worked.credit === "worked-lineage-set");
  const processOnly = resolveFitnessCredit({ by: null, matrixAgentId: "agent-process-000" });
  ok("credit: no roster falls back to process matrix agent", processOnly.agentIds[0] === "agent-process-000" && processOnly.credit === "process-agent");
  const unmapped = resolveFitnessCredit({ by: "reuse", lineageRoster: roster });
  ok("credit: non-member labels do not hash into arbitrary lineage", unmapped.agentIds.length === 0 && unmapped.credit === "explicit-unmapped");
  const outcomeRows = attributionRowsForOutcome({ task: { benchmark: "arc", id: "t1" }, ok: false, workedAssignees: ["lead", "engineer"], lineageRoster: roster });
  ok("rowsForOutcome: emits one row per credited worked lineage", outcomeRows.length === 2 && outcomeRows.every((r) => r.credit === "worked-lineage-set" && r.task === "t1"));

  console.log("[fitness-attribution-selftest] " + pass + " pass / " + fail + " fail");
  console.log(log.join("\n"));
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runFitnessAttributionSelftest() ? 0 : 1;
}

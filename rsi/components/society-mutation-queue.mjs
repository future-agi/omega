// society-mutation-queue - durable actuation records for society genome changes.
//
// This is intentionally pure: omega-org decides when external evidence exists,
// this component turns genome mutation proposals into stable queue records, and
// omega-matrix can turn selected records into source-change goals. The actual
// code rewrite still goes through propose_source_patch/promote-source.

import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { hardDeniedSourceFiles } from "./source-path-firewall.mjs";

export const SOCIETY_MUTATION_PROTOCOL = "omega-society-mutation/v0";
const STATUS_RANK = { queued: 1, enacted: 2, evaluated: 3, rejected: 4, promotable: 5 };

function cleanText(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function cleanId(value, fallback = "mutation") {
  return cleanText(value || fallback, 160)
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]+/g, "_")
    .replace(/^_+|_+$/g, "") || fallback;
}

function hash(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 20);
}

function taskKey(task) {
  const benchmark = cleanText(task && task.benchmark, 80).toLowerCase();
  const id = cleanText(task && (task.id || task.taskId || task._file), 160).replace(/\.json$/i, "");
  return benchmark || id ? (benchmark || "task") + ":" + (id || "unknown") : "";
}

function compactCreditRows(rows) {
  return (Array.isArray(rows) ? rows : []).slice(0, 8).map((r) => ({
    target: cleanText(r && r.target, 160),
    kind: cleanText(r && r.kind, 40),
    id: cleanText(r && r.id, 120),
    credit: Number(r && r.credit) || 0,
    events: Number(r && r.events) || 0,
  }));
}

// Files a mutation's source patch is pointed at. Only files a proposal may touch: the runner rsi/runtime/omega-org.mjs
// is hard-denied by the source-path firewall, so role and default mutations point at the one runner module the
// firewall lets a proposal edit, rsi/runtime/omega-org/society-genome-runtime.mjs (role mandates), and tool and
// memory mutations at their components only (C3, 2026-10-22). withoutDeniedHints() also cleans stored records.
const ROLE_RUNTIME = "rsi/runtime/omega-org/society-genome-runtime.mjs";
export const SOCIETY_MUTATION_FILE_HINTS = Object.freeze({
  role: ["rsi/components/role-emergence.mjs", ROLE_RUNTIME],
  "tool.forge": ["rsi/components/tool-lifecycle.mjs", "rsi/components/tool-forge-exposure-policy.mjs", "rsi/components/tool-compounding.mjs"],
  "memory.policy": ["rsi/components/brain-memory.mjs"],
  "topology.rewire": ["rsi/components/society-workboard.mjs", "rsi/components/task-batch-tree.mjs"],
  reasoning: ["rsi/components/reasoning-frontier.mjs"],
  delegate: ["rsi/components/delegate-discipline.mjs"],
  default: ["rsi/components/society-genome.mjs", ROLE_RUNTIME],
});

function withoutDeniedHints(files = []) {
  const list = [...new Set((Array.isArray(files) ? files : []).map((x) => String(x || "").trim()).filter(Boolean))];
  const denied = new Set(hardDeniedSourceFiles(list));
  return list.filter((file) => !denied.has(file));
}

function inferFilesHint(proposal) {
  const op = cleanText(proposal && proposal.operator, 80);
  const target = cleanText(proposal && proposal.target, 160);
  const hints = SOCIETY_MUTATION_FILE_HINTS;
  if (op.startsWith("role.")) return withoutDeniedHints(hints.role);
  if (op === "tool.forge") return withoutDeniedHints(hints["tool.forge"]);
  if (op === "memory.policy") return withoutDeniedHints(hints["memory.policy"]);
  if (op === "topology.rewire") return withoutDeniedHints(hints["topology.rewire"]);
  if (target.includes("reasoning")) return withoutDeniedHints(hints.reasoning);
  if (target.includes("delegate") || target.includes("artifact")) return withoutDeniedHints(hints.delegate);
  return withoutDeniedHints(hints.default);
}

export function buildSocietyMutationQueueRecords({
  genome = null,
  proposals = [],
  credit = null,
  task = null,
  outcome = "",
  teamId = 0,
  matrixAgentId = "",
  source = "society-genome-credit",
  ts = null,
} = {}) {
  const when = ts || new Date().toISOString();
  const tk = taskKey(task);
  return (Array.isArray(proposals) ? proposals : []).filter(Boolean).map((proposal) => {
    const seed = {
      architectureFingerprint: genome && (genome.architectureFingerprint || genome.fingerprint) || "",
      snapshotFingerprint: genome && genome.snapshotFingerprint || "",
      taskKey: tk,
      operator: proposal.operator,
      target: proposal.target,
      reason: proposal.reason,
    };
    const id = "socmut-" + hash(seed);
    return {
      protocol: SOCIETY_MUTATION_PROTOCOL,
      id,
      ts: when,
      status: "queued",
      source: cleanText(source, 120),
      genomeId: cleanText(genome && genome.id, 160),
      architectureFingerprint: cleanText(genome && (genome.architectureFingerprint || genome.fingerprint), 80),
      instanceFingerprint: cleanText(genome && genome.instanceFingerprint, 80),
      genomeFingerprint: cleanText(genome && (genome.fingerprint || genome.architectureFingerprint), 80),
      snapshotFingerprint: cleanText(genome && genome.snapshotFingerprint, 80),
      generation: Number(genome && genome.generation) || 0,
      teamId: Number(teamId) || 0,
      matrixAgentId: cleanText(matrixAgentId, 160),
      benchmark: cleanText(task && task.benchmark, 80).toLowerCase(),
      task: cleanText(task && (task.id || task.taskId || task._file), 160).replace(/\.json$/i, ""),
      taskKey: tk,
      outcome: cleanText(outcome, 60),
      proposal: {
        id: cleanText(proposal.id, 160),
        operator: cleanText(proposal.operator, 80),
        target: cleanText(proposal.target, 160),
        reason: cleanText(proposal.reason, 600),
        gate: cleanText(proposal.gate, 360),
        risk: cleanText(proposal.risk, 300),
      },
      evidenceSummary: {
        ok: credit && credit.ok === true,
        skipped: credit && credit.skipped === true,
        positive: compactCreditRows(credit && credit.positive),
        negative: compactCreditRows(credit && credit.negative),
      },
      actuation: {
        lane: "matrix-v2-goal",
        requiredTool: "propose_source_patch",
        filesHint: inferFilesHint(proposal),
        rule: "inspect existing code first; patch a reusable component or runtime wiring; promote only after syntax, selftest/smoke, and no-regression evidence",
      },
    };
  });
}

export function latestSocietyMutationState(rows = []) {
  const latest = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.protocol !== SOCIETY_MUTATION_PROTOCOL || !row.id) continue;
    const prev = latest.get(row.id);
    const prevRank = STATUS_RANK[cleanId(prev && prev.status || "queued", "queued")] || 0;
    const nextRank = STATUS_RANK[cleanId(row.status || "queued", "queued")] || 0;
    if (!prev || nextRank >= prevRank) latest.set(row.id, row);
  }
  return [...latest.values()];
}

export function summarizeSocietyMutationQueue(rows = []) {
  const current = latestSocietyMutationState(rows);
  const summary = { totalEvents: 0, total: 0, byStatus: {}, byOperator: {}, queued: 0, enacted: 0, evaluated: 0, promotable: 0, rejected: 0, latest: [] };
  for (const row of Array.isArray(rows) ? rows : []) if (row && row.protocol === SOCIETY_MUTATION_PROTOCOL) summary.totalEvents++;
  for (const row of current) {
    if (!row || row.protocol !== SOCIETY_MUTATION_PROTOCOL) continue;
    summary.total++;
    const status = cleanId(row.status || "unknown", "unknown");
    const op = cleanId(row.proposal && row.proposal.operator || "unknown", "unknown");
    summary.byStatus[status] = (summary.byStatus[status] || 0) + 1;
    summary.byOperator[op] = (summary.byOperator[op] || 0) + 1;
    if (status === "queued") summary.queued++;
    if (status === "enacted") summary.enacted++;
    if (status === "evaluated") summary.evaluated++;
    if (status === "promotable") summary.promotable++;
    if (status === "rejected") summary.rejected++;
    summary.latest.push(row);
  }
  summary.latest = summary.latest.slice(-10).reverse();
  return summary;
}

export function selectSocietyMutations(rows = [], { id = "", status = "queued", limit = 20 } = {}) {
  const wanted = cleanText(id, 160);
  const st = cleanId(status || "", "");
  const selected = [];
  for (const row of latestSocietyMutationState(rows).slice().reverse()) {
    if (!row || row.protocol !== SOCIETY_MUTATION_PROTOCOL || !row.id) continue;
    if (wanted && row.id !== wanted) continue;
    if (!wanted && st && cleanId(row.status || "", "") !== st) continue;
    selected.push(row);
    if (selected.length >= limit) break;
  }
  return selected;
}

export function renderSocietyMutationGoal(record) {
  if (!record || record.protocol !== SOCIETY_MUTATION_PROTOCOL) return "";
  const p = record.proposal || {};
  const files = record.actuation && Array.isArray(record.actuation.filesHint) ? withoutDeniedHints(record.actuation.filesHint).join(", ") : "";
  const neg = record.evidenceSummary && Array.isArray(record.evidenceSummary.negative)
    ? record.evidenceSummary.negative.map((r) => r.target + "=" + r.credit).join("; ")
    : "";
  return [
    "Implement queued society-genome mutation " + record.id + ".",
    "This is Matrix self-improvement work, not a benchmark answer. Inspect the existing codebase and transcripts/governance first, preserve modular reusable components, and avoid task-specific ARC hardcoding.",
    "Mutation: operator=" + cleanText(p.operator, 80) + " target=" + cleanText(p.target, 160) + ".",
    "Reason: " + cleanText(p.reason, 900),
    "Gate: " + cleanText(p.gate, 500),
    "Risk: " + cleanText(p.risk, 400),
    "Evidence: genome=" + cleanText(record.genomeId, 160) + " fp=" + cleanText(record.genomeFingerprint, 80) + " task=" + cleanText(record.taskKey, 180) + " outcome=" + cleanText(record.outcome, 60) + (neg ? " negativeCredit=" + neg : ""),
    "Likely files/components: " + files + ".",
    "Required actuation: if code must change, use propose_source_patch with a unified diff, expected metric delta, rollback plan, and verification plan. Verify syntax plus relevant component selftests/smoke before asking Matrix promotion.",
  ].join(" ");
}

export function runSocietyMutationQueueSelftest() {
  let pass = 0, fail = 0; const log = [];
  const ok = (name, cond) => { if (cond) { pass++; log.push("  ok " + name); } else { fail++; log.push("  FAIL " + name); } };
  const genome = { id: "sg", fingerprint: "abc", snapshotFingerprint: "snap", generation: 2 };
  const proposal = { id: "p1", operator: "role.add", target: "artifact_producer", reason: "no candidate", gate: "paired eval", risk: "coordination" };
  const records = buildSocietyMutationQueueRecords({ genome, proposals: [proposal], credit: { ok: false, negative: [{ target: "role:engineer", kind: "role", id: "engineer", credit: -0.25, events: 1 }] }, task: { benchmark: "arc", id: "x" }, outcome: "fail" });
  ok("builds one queued record", records.length === 1 && records[0].status === "queued");
  ok("id is stable", records[0].id === buildSocietyMutationQueueRecords({ genome, proposals: [proposal], task: { benchmark: "arc", id: "x" }, outcome: "fail" })[0].id);
  ok("summary counts queued/operator", summarizeSocietyMutationQueue(records).queued === 1 && summarizeSocietyMutationQueue(records).byOperator["role.add"] === 1);
  ok("select returns latest queued", selectSocietyMutations(records, { limit: 1 })[0].id === records[0].id);
  const enacted = { ...records[0], status: "enacted", enactedAt: "now" };
  ok("state: enacted row replaces queued row", summarizeSocietyMutationQueue([records[0], enacted]).queued === 0 && summarizeSocietyMutationQueue([records[0], enacted]).enacted === 1);
  ok("select: queued hides enacted latest state", selectSocietyMutations([records[0], enacted], { status: "queued" }).length === 0);
  const promotable = { ...records[0], status: "promotable", evaluatedAt: "later" };
  ok("state: terminal status is not downgraded by duplicate queue row", summarizeSocietyMutationQueue([records[0], promotable, records[0]]).promotable === 1);
  ok("goal names propose_source_patch", /propose_source_patch/.test(renderSocietyMutationGoal(records[0])));
  const hintFor = (operator, target = "x") => buildSocietyMutationQueueRecords({ genome, proposals: [{ id: "h", operator, target }], task: { benchmark: "arc", id: "x" }, outcome: "fail" })[0].actuation.filesHint;
  ok("role mutations point at the editable runner module, not the runner", hintFor("role.add").includes("rsi/runtime/omega-org/society-genome-runtime.mjs") && !hintFor("role.add").includes("rsi/runtime/omega-org.mjs"));
  ok("no mutation operator is pointed at a hard-denied file", ["role.add", "role.mutate", "tool.forge", "memory.policy", "topology.rewire", "organ.mutate"].every((op) => hardDeniedSourceFiles(hintFor(op)).length === 0));
  ok("the hint table names no hard-denied file", hardDeniedSourceFiles(Object.values(SOCIETY_MUTATION_FILE_HINTS).flat()).length === 0);
  const legacyGoal = renderSocietyMutationGoal({ ...records[0], actuation: { ...records[0].actuation, filesHint: ["rsi/components/role-emergence.mjs", "rsi/runtime/omega-org.mjs"] } });
  ok("a stored record's hard-denied hint is not rendered", legacyGoal.includes("rsi/components/role-emergence.mjs") && !legacyGoal.includes("rsi/runtime/omega-org.mjs"));
  console.log("[society-mutation-queue-selftest] " + pass + " pass / " + fail + " fail");
  console.log(log.join("\n"));
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSocietyMutationQueueSelftest() ? 0 : 1;
}

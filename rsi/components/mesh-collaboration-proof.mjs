#!/usr/bin/env node
// mesh-collaboration-proof - structured proof that a task cell collaborated over mesh.
//
// Mesh traffic alone can be hollow protocol traffic. This component joins the
// committee, mesh, role-evidence, candidate-snapshot, and oracle ledger rows for
// one same-task cell and reports whether multiple roles actually shared evidence
// before the oracle boundary. It does not grade solve quality; the oracle row
// remains the truth for pass/fail.

import { fileURLToPath } from "node:url";
import { classifyTaskCellRoleEvidence } from "./task-cell-evidence-quality.mjs";

export const MESH_COLLABORATION_PROOF_PROTOCOL = "omega-mesh-collaboration-proof/v0";

function cleanTask(value) {
  return String(value == null ? "" : value).replace(/^(tb2|swe|arc):/, "");
}

function cleanBench(value) {
  return String(value == null ? "" : value).trim().toLowerCase();
}

function cleanTeam(value) {
  return String(value == null ? "" : value).trim();
}

function parseTime(ts) {
  const n = Date.parse(String(ts || ""));
  return Number.isFinite(n) ? n : 0;
}

function sameCell(row, { benchmark = "", task = "", team = "" } = {}) {
  if (!row) return false;
  if (benchmark && cleanBench(row.benchmark) !== cleanBench(benchmark)) return false;
  if (task && cleanTask(row.task || row.taskId) !== cleanTask(task)) return false;
  if (team && row.team !== undefined && cleanTeam(row.team) !== cleanTeam(team)) return false;
  return true;
}

function latest(rows = []) {
  return [...rows].sort((a, b) => parseTime(a.ts) - parseTime(b.ts)).at(-1) || null;
}

function sumNumber(rows = [], key) {
  return rows.reduce((sum, row) => sum + (Number(row && row[key]) || 0), 0);
}

function uniqueCount(rows = [], key) {
  const seen = new Set();
  for (const row of rows) {
    const value = String(row && row[key] || "").trim();
    if (value) seen.add(value);
  }
  return seen.size;
}

function substantiveRoleEvidenceCount(rows = []) {
  return rows.filter((row) => {
    const content = String(row && row.content || "").trim();
    if (content.length < 80) return false;
    if (!/phase=|artifact=|candidate|proof|oracle|patch|container|test|error|fail|pass/i.test(content)) return false;
    return true;
  }).length;
}

function ledgerMatches(row, cell) {
  return sameCell(row, cell) && ["pass", "fail", "skip"].includes(String(row && row.oracle || ""));
}

export function buildMeshCollaborationProof({
  auditRows = [],
  ledgerRows = [],
  meshArtifact = {},
} = {}, {
  benchmark = "",
  task = "",
  team = "",
  minRoles = 4,
  minRoleEvidence = 4,
  windowMs = 20 * 60 * 1000,
} = {}) {
  const committees = (auditRows || [])
    .filter((row) => row && row.kind === "cell-committee-staffed")
    .filter((row) => sameCell(row, { benchmark, task, team }))
    .sort((a, b) => parseTime(b.ts) - parseTime(a.ts));
  const committee = committees[0] || null;
  const cell = {
    benchmark: cleanBench(benchmark || (committee && committee.benchmark)),
    task: cleanTask(task || (committee && (committee.task || committee.taskId))),
    team: cleanTeam(team || (committee && committee.team)),
  };
  const beforeTs = committee && committee.ts || "";
  const before = parseTime(beforeTs);
  const after = before ? before - Math.max(0, Number(windowMs) || 0) : 0;
  const inWindow = (row) => {
    const t = parseTime(row && row.ts);
    return !before || (t > 0 && t >= after && t <= before + 1000);
  };

  const intentRows = (auditRows || []).filter((row) => row && row.kind === "cell-mesh-intent" && sameCell(row, cell) && inWindow(row));
  const outcomeRows = (auditRows || []).filter((row) => row && row.kind === "cell-mesh-outcome" && sameCell(row, cell) && inWindow(row));
  const roleRows = (auditRows || []).filter((row) => row && row.kind === "cell-role-evidence" && sameCell(row, cell) && inWindow(row));
  const candidateRows = (auditRows || []).filter((row) => row && row.kind === "candidate-audit-snapshot" && sameCell(row, cell) && inWindow(row));
  const ledger = latest((ledgerRows || []).filter((row) => ledgerMatches(row, cell)));
  const candidate = latest(candidateRows);
  const roleEvidence = classifyTaskCellRoleEvidence(roleRows, {
    benchmark: cell.benchmark,
    task: cell.task,
    beforeTs: beforeTs || (ledger && ledger.ts) || "",
    windowMs,
  });

  const rolesPlanned = Array.isArray(committee && committee.roles) ? committee.roles.length : Number(committee && committee.roles) || 0;
  const rolesWorked = Array.isArray(committee && committee.worked) ? committee.worked.length : Number(committee && committee.membersWorked) || Number(ledger && ledger.membersWorked) || 0;
  const intentDelivered = sumNumber(intentRows, "delivered");
  const outcomeDelivered = sumNumber(outcomeRows, "delivered");
  const distinctEvidenceRoles = uniqueCount(roleRows, "role");
  const artifactQueuedRoles = roleRows.filter((row) => row.artifactQueued === true || /artifact=queued/i.test(String(row.content || ""))).length;
  const substantiveRows = substantiveRoleEvidenceCount(roleRows);
  const candidateCount = Number((candidate && candidate.snapshot && candidate.snapshot.candidateCount) ?? (committee && committee.candidates) ?? (ledger && ledger.candidates) ?? 0) || 0;
  const acceptedCount = Number(candidate && candidate.snapshot && candidate.snapshot.acceptedCount) || 0;
  const meshDelivered = Math.max(
    Number(meshArtifact && meshArtifact.stats && meshArtifact.stats.delivered) || 0,
    Number(ledger && ledger.meshDelivered) || 0,
    intentDelivered + outcomeDelivered,
  );
  const collaborationOk =
    Boolean(committee) &&
    rolesPlanned >= minRoles &&
    intentDelivered > 0 &&
    outcomeDelivered > 0 &&
    distinctEvidenceRoles >= Math.min(minRoleEvidence, rolesPlanned || minRoleEvidence) &&
    substantiveRows >= Math.min(minRoleEvidence, rolesPlanned || minRoleEvidence);

  return {
    protocol: MESH_COLLABORATION_PROOF_PROTOCOL,
    benchmark: cell.benchmark,
    task: cell.task,
    team: cell.team,
    ok: collaborationOk,
    proofStatus: collaborationOk
      ? (ledger && ledger.oracle === "pass" ? "PASS_COLLABORATION_AND_ORACLE" : "PASS_COLLABORATION_WITH_SOLVE_GAP")
      : "INSUFFICIENT_COLLABORATION_EVIDENCE",
    committeeTs: beforeTs,
    rolesPlanned,
    rolesWorked,
    distinctEvidenceRoles,
    substantiveRows,
    artifactQueuedRoles,
    intentDelivered,
    outcomeDelivered,
    meshDelivered,
    candidateCount,
    acceptedCount,
    roleEvidence,
    oracle: ledger && ledger.oracle || "",
    solved: Boolean(ledger && ledger.solved),
    reason: collaborationOk
      ? "same-task committee exchanged mesh intent/outcome and role evidence before oracle boundary"
      : "missing same-task committee, mesh delivery, or substantive role evidence",
  };
}

export function meshCollaborationAuditRow(proof = {}, extra = {}) {
  return {
    ts: new Date().toISOString(),
    kind: "mesh-collaboration-proof",
    protocol: MESH_COLLABORATION_PROOF_PROTOCOL,
    ...proof,
    ...extra,
  };
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass += 1;
    else {
      fail += 1;
      console.error("[mesh-collaboration-proof-selftest] FAIL " + name);
    }
  };
  const ts = "2026-01-01T00:00:10.000Z";
  const roleRows = ["problem_framer", "environment_operator", "code_localizer", "test_runner"].map((role, i) => ({
    ts: "2026-01-01T00:00:0" + (5 + i) + ".000Z",
    kind: "cell-role-evidence",
    benchmark: "tb2",
    task: "hard",
    team: 0,
    role,
    artifactQueued: i === 3,
    content: "[role-evidence] role=" + role + " phase=delegate-complete artifact=" + (i === 3 ? "queued" : "none") + " candidates=1 proof says candidate/test/error details were shared",
  }));
  const proof = buildMeshCollaborationProof({
    auditRows: [
      { ts, kind: "cell-committee-staffed", benchmark: "tb2", task: "hard", team: 0, roles: ["problem_framer", "environment_operator", "code_localizer", "test_runner"], worked: ["lead", "problem_framer", "environment_operator", "code_localizer", "test_runner"], candidates: 1 },
      { ts: "2026-01-01T00:00:06.000Z", kind: "cell-mesh-intent", benchmark: "tb2", task: "hard", team: 0, delivered: 12 },
      { ts: "2026-01-01T00:00:09.000Z", kind: "cell-mesh-outcome", benchmark: "tb2", task: "hard", team: 0, delivered: 4 },
      ...roleRows,
      { ts, kind: "candidate-audit-snapshot", benchmark: "tb2", task: "hard", team: 0, snapshot: { candidateCount: 1, acceptedCount: 1 } },
    ],
    ledgerRows: [{ ts, benchmark: "tb2", task: "hard", team: "0", oracle: "fail", solved: false, meshDelivered: 16, candidates: 1 }],
    meshArtifact: { stats: { delivered: 16 } },
  }, { minRoles: 4, minRoleEvidence: 4 });
  ok("same-task collaboration passes", proof.ok === true && proof.proofStatus === "PASS_COLLABORATION_WITH_SOLVE_GAP");
  ok("counts roles and mesh", proof.rolesPlanned === 4 && proof.distinctEvidenceRoles === 4 && proof.intentDelivered === 12 && proof.outcomeDelivered === 4);
  ok("keeps oracle separate", proof.oracle === "fail" && proof.solved === false);
  const weak = buildMeshCollaborationProof({ auditRows: [], ledgerRows: [] });
  ok("empty evidence fails explicitly", weak.ok === false && weak.proofStatus === "INSUFFICIENT_COLLABORATION_EVIDENCE");
  console.log("[mesh-collaboration-proof-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}

#!/usr/bin/env node
// producer-proof-chain - join producer proof obligation -> smoke proof -> readiness -> oracle.
//
// The producer-proof organs can be active while a later hard probe still skips
// because the selected candidate was not producer-verified. This component makes
// that chain explicit and keeps oracle pass/fail separate from producer-proof
// readiness.

import { fileURLToPath } from "node:url";

export const PRODUCER_PROOF_CHAIN_PROTOCOL = "omega-producer-proof-chain/v0";

function clean(value, max = 4000) {
  return String(value == null ? "" : value).replace(/\r\n/g, "\n").trim().slice(0, max);
}

function cleanBench(value) {
  const s = clean(value, 80).toLowerCase();
  if (s.includes("tb")) return "tb2";
  if (s.includes("swe")) return "swe";
  if (s.includes("arc")) return "arc";
  return s || "";
}

function cleanTask(value) {
  return clean(value, 240).replace(/^(tb2|swe|arc):/, "");
}

function cleanTeam(value) {
  return clean(value, 80);
}

function parseTime(ts) {
  const n = Date.parse(String(ts || ""));
  return Number.isFinite(n) ? n : 0;
}

function sameCell(row, { benchmark = "", task = "", team = "" } = {}) {
  if (!row) return false;
  if (benchmark && cleanBench(row.benchmark) !== cleanBench(benchmark)) return false;
  if (task && cleanTask(row.task || row.taskId) !== cleanTask(task)) return false;
  if (team && row.team !== undefined) {
    const rowTeam = cleanTeam(row.team);
    if (rowTeam && rowTeam !== cleanTeam(team)) return false;
  }
  return true;
}

function sortAsc(rows = []) {
  return [...rows].sort((a, b) => parseTime(a.ts) - parseTime(b.ts));
}

function latest(rows = []) {
  return sortAsc(rows).at(-1) || null;
}

function latestReadiness(auditRows = [], cell = {}) {
  return latest((auditRows || []).filter((row) => row && row.kind === "candidate-oracle-readiness" && sameCell(row, cell)));
}

function latestVerifiedReadiness(auditRows = [], cell = {}) {
  return latest((auditRows || []).filter((row) =>
    row &&
    row.kind === "candidate-oracle-readiness" &&
    sameCell(row, cell) &&
    row.status === "verified" &&
    row.action === "grade"
  ));
}

function latestProducerProofSignal(auditRows = [], cell = {}) {
  const kinds = new Set([
    "candidate-oracle-readiness",
    "producer-proof-obligation",
    "producer-smoke-proof",
    "producer-proof-repair-handoff",
  ]);
  return latest((auditRows || []).filter((row) => row && kinds.has(row.kind) && sameCell(row, cell)));
}

function inWindow(row, centerTs, windowMs) {
  const center = parseTime(centerTs);
  if (!center) return true;
  const t = parseTime(row && row.ts);
  return t > 0 && t >= center - Math.max(0, Number(windowMs) || 0) && t <= center + 1000;
}

function chainRows(auditRows = [], cell = {}, centerTs = "", windowMs = 20 * 60 * 1000) {
  const rows = (auditRows || []).filter((row) => sameCell(row, cell) && inWindow(row, centerTs, windowMs));
  return {
    obligationRows: rows.filter((row) => row.kind === "producer-proof-obligation"),
    smokeRows: rows.filter((row) => row.kind === "producer-smoke-proof"),
    readinessRows: rows.filter((row) => row.kind === "candidate-oracle-readiness"),
    snapshotRows: rows.filter((row) => row.kind === "candidate-audit-snapshot"),
  };
}

function latestOracleFromSnapshot(snapshotRows = []) {
  const row = latest(snapshotRows);
  const oracle = row && row.snapshot && row.snapshot.oracle;
  return oracle && typeof oracle === "object" ? oracle : null;
}

function latestLedger(ledgerRows = [], cell = {}) {
  return latest((ledgerRows || []).filter((row) =>
    sameCell(row, cell) &&
    ["pass", "fail", "skip"].includes(String(row && row.oracle || ""))
  ));
}

function countStrongSmoke(rows = []) {
  return rows.filter((row) => row && row.kind === "producer-smoke-proof" && row.ok === true && row.strong === true && row.queued === true).length;
}

function countVerifiedOutcomes(rows = []) {
  return rows.filter((row) =>
    row &&
    row.kind === "producer-proof-obligation" &&
    (row.verifiedCandidateQueued === true ||
      (row.outcome && row.outcome.producerProof === true && row.outcome.artifactQueued === true) ||
      (row.autoResult && row.autoResult.tb2Verified === true))
  ).length;
}

function statusFor({ readiness, strongSmokeRows, verifiedOutcomeRows, oracle }) {
  if (readiness && readiness.status === "verified" && readiness.action === "grade") {
    if (oracle && oracle.ok === true) return "PASS_PRODUCER_CHAIN_AND_ORACLE";
    return "PASS_PRODUCER_CHAIN_WITH_ORACLE_GAP";
  }
  if (readiness && readiness.action === "block") return "BLOCKED_BY_CANDIDATE_READINESS";
  if (strongSmokeRows > 0 || verifiedOutcomeRows > 0) return "PARTIAL_PRODUCER_PROOF_NOT_SELECTED";
  return "MISSING_PRODUCER_PROOF";
}

export function buildProducerProofChainProof({
  auditRows = [],
  ledgerRows = [],
} = {}, {
  benchmark = "",
  task = "",
  team = "",
  windowMs = 20 * 60 * 1000,
} = {}) {
  const seed = latestProducerProofSignal(auditRows, { benchmark, task, team }) || null;
  const cell = {
    benchmark: cleanBench(benchmark || (seed && seed.benchmark)),
    task: cleanTask(task || (seed && (seed.task || seed.taskId))),
    team: cleanTeam(team || (seed && seed.team)),
  };
  const latestChainSignal = latestProducerProofSignal(auditRows, cell);
  const latestGlobalReadiness = latestReadiness(auditRows, cell);
  const verifiedReadiness = latestVerifiedReadiness(auditRows, cell);
  const centerTs = latestChainSignal && latestChainSignal.ts || latestGlobalReadiness && latestGlobalReadiness.ts || seed && seed.ts || "";
  const rows = chainRows(auditRows, cell, centerTs, windowMs);
  const readiness = latest(rows.readinessRows);
  const oracle = latestOracleFromSnapshot(rows.snapshotRows) || latestLedger(ledgerRows, cell) || {};
  const strongSmokeRows = countStrongSmoke(rows.smokeRows);
  const verifiedOutcomeRows = countVerifiedOutcomes(rows.obligationRows);
  const proofStatus = statusFor({ readiness, strongSmokeRows, verifiedOutcomeRows, oracle });
  const latestVerifiedRows = verifiedReadiness ? chainRows(auditRows, cell, verifiedReadiness.ts, windowMs) : null;
  const priorStrongSmokeRows = latestVerifiedRows ? countStrongSmoke(latestVerifiedRows.smokeRows) : 0;
  const priorVerifiedOutcomeRows = latestVerifiedRows ? countVerifiedOutcomes(latestVerifiedRows.obligationRows) : 0;
  const staleReadinessIgnored = Boolean(
    latestGlobalReadiness &&
    latestChainSignal &&
    latestGlobalReadiness !== readiness &&
    parseTime(latestGlobalReadiness.ts) < parseTime(latestChainSignal.ts)
  );

  return {
    protocol: PRODUCER_PROOF_CHAIN_PROTOCOL,
    benchmark: cell.benchmark,
    task: cell.task,
    team: cell.team,
    ok: proofStatus.startsWith("PASS_"),
    proofStatus,
    readinessStatus: clean(readiness && readiness.status, 80),
    readinessAction: clean(readiness && readiness.action, 80),
    readinessReason: clean(readiness && readiness.reason, 240),
    latestReadinessTs: clean(readiness && readiness.ts, 80),
    latestGlobalReadinessTs: clean(latestGlobalReadiness && latestGlobalReadiness.ts, 80),
    latestChainSignalKind: clean(latestChainSignal && latestChainSignal.kind, 120),
    latestChainSignalTs: clean(latestChainSignal && latestChainSignal.ts, 80),
    staleReadinessIgnored,
    obligationRows: rows.obligationRows.length,
    smokeRows: rows.smokeRows.length,
    strongSmokeRows,
    verifiedOutcomeRows,
    snapshotRows: rows.snapshotRows.length,
    oracle: clean(oracle && oracle.oracle, 40),
    oracleOk: oracle && oracle.ok === true,
    oracleSkipped: oracle && oracle.skipped === true,
    oracleReason: clean(oracle && oracle.reason, 300),
    hadPriorVerifiedChain: Boolean(verifiedReadiness),
    priorVerifiedTs: clean(verifiedReadiness && verifiedReadiness.ts, 80),
    priorStrongSmokeRows,
    priorVerifiedOutcomeRows,
    reason: proofStatus === "BLOCKED_BY_CANDIDATE_READINESS"
      ? "latest selected heavy candidate lacked producer execution proof"
      : proofStatus === "PASS_PRODUCER_CHAIN_WITH_ORACLE_GAP"
      ? "producer proof chain selected a verified candidate, but oracle did not pass"
      : proofStatus === "PASS_PRODUCER_CHAIN_AND_ORACLE"
      ? "producer proof chain selected a verified candidate and oracle passed"
      : staleReadinessIgnored && (strongSmokeRows > 0 || verifiedOutcomeRows > 0)
      ? "newer producer proof exists after the last readiness block; awaiting a fresh selection/oracle row"
      : "producer proof chain incomplete for the selected candidate",
  };
}

export function producerProofChainAuditRow(proof = {}, extra = {}) {
  return {
    ts: new Date().toISOString(),
    kind: "producer-proof-chain-proof",
    ...proof,
    ...extra,
  };
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => cond ? pass++ : (fail++, console.error("[producer-proof-chain-selftest] FAIL " + name));
  const base = {
    benchmark: "tb2",
    task: "hard",
    team: 0,
  };
  const rows = [
    { ts: "2026-01-01T00:00:01.000Z", kind: "producer-proof-obligation", ...base, verifiedCandidateQueued: true, outcome: { producerProof: true, artifactQueued: true } },
    { ts: "2026-01-01T00:00:02.000Z", kind: "producer-smoke-proof", ...base, ok: true, strong: true, queued: true },
    { ts: "2026-01-01T00:00:03.000Z", kind: "candidate-oracle-readiness", ...base, status: "verified", action: "grade", reason: "selected-candidate-has-producer-execution-proof" },
    { ts: "2026-01-01T00:00:04.000Z", kind: "candidate-audit-snapshot", ...base, snapshot: { oracle: { ok: false, skipped: false, oracle: "fail", reason: "wrong answer" } } },
  ];
  const passProof = buildProducerProofChainProof({ auditRows: rows, ledgerRows: [] }, { benchmark: "tb2", task: "hard" });
  ok("verified chain is pass with oracle gap", passProof.proofStatus === "PASS_PRODUCER_CHAIN_WITH_ORACLE_GAP" && passProof.strongSmokeRows === 1);
  const blocked = buildProducerProofChainProof({ auditRows: [
    ...rows,
    { ts: "2026-01-01T00:10:00.000Z", kind: "candidate-oracle-readiness", ...base, status: "unverified-heavy-artifact", action: "block", reason: "heavy-benchmark-candidate-has-no-producer-execution-proof" },
    { ts: "2026-01-01T00:10:01.000Z", kind: "candidate-audit-snapshot", ...base, snapshot: { oracle: { ok: false, skipped: true, oracle: "skip", reason: "blocked" } } },
  ], ledgerRows: [] }, { benchmark: "tb2", task: "hard" });
  ok("latest block is explicit but prior chain is retained", blocked.proofStatus === "BLOCKED_BY_CANDIDATE_READINESS" && blocked.hadPriorVerifiedChain === true);
  const repairedAfterBlock = buildProducerProofChainProof({ auditRows: [
    ...rows,
    { ts: "2026-01-01T00:10:00.000Z", kind: "candidate-oracle-readiness", ...base, status: "unverified-heavy-artifact", action: "block", reason: "heavy-benchmark-candidate-has-no-producer-execution-proof" },
    { ts: "2026-01-01T00:10:01.000Z", kind: "candidate-audit-snapshot", ...base, snapshot: { oracle: { ok: false, skipped: true, oracle: "skip", reason: "blocked" } } },
    { ts: "2026-01-01T00:40:00.000Z", kind: "producer-smoke-proof", ...base, team: "", ok: true, strong: true, queued: true },
    { ts: "2026-01-01T00:40:01.000Z", kind: "producer-proof-obligation", ...base, phase: "post-repair", verifiedCandidateQueued: true, outcome: { producerProof: true, artifactQueued: true } },
  ], ledgerRows: [] }, { benchmark: "tb2", task: "hard" });
  ok("newer producer proof is not hidden by stale readiness block",
    repairedAfterBlock.proofStatus === "PARTIAL_PRODUCER_PROOF_NOT_SELECTED" &&
    repairedAfterBlock.strongSmokeRows === 1 &&
    repairedAfterBlock.verifiedOutcomeRows === 1 &&
    repairedAfterBlock.staleReadinessIgnored === true);
  ok("audit row carries kind", producerProofChainAuditRow(passProof).kind === "producer-proof-chain-proof");
  const empty = buildProducerProofChainProof({ auditRows: [], ledgerRows: [] });
  ok("empty proof reports missing", empty.proofStatus === "MISSING_PRODUCER_PROOF");
  console.log("[producer-proof-chain-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}

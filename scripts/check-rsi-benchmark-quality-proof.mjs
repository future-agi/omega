#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { honestScoreboard, isHonestSolve } from "../rsi/components/honest-scoreboard.mjs";
import { classifyTaskCellRoleEvidence } from "../rsi/components/task-cell-evidence-quality.mjs";
import { buildProducerProofChainProof } from "../rsi/components/producer-proof-chain.mjs";
import {
  buildPostOracleRepairProgressProof,
  renderPostOracleRepairProgressEvidence,
} from "../rsi/components/post-oracle-repair-progress.mjs";
import { csvEscape } from "../rsi/components/proof-csv.mjs";
import { resolveRsiProofLayout } from "../rsi/runtime/proof-layout.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const proofLayout = resolveRsiProofLayout({ repositoryRoot: repo });
const ledgerPath = proofLayout.runtime("omega-org.ledger.jsonl");
const auditPath = proofLayout.runtime("omega-org.audit.jsonl");
const repairContractPath = proofLayout.brain("post-oracle-repair-contracts.jsonl");
const outputPath = proofLayout.csv("BENCHMARK_QUALITY_PROOF.csv");
const strictRuntime = process.argv.includes("--strict-runtime");

const hardTargets = [
  { benchmark: "tb2", task: "path-tracing-reverse", skillset: "graphics/build/test oracle", expected: "hard TB2 work-container execution" },
  { benchmark: "tb2", task: "qemu-alpine-ssh", skillset: "virtualization/networking/specialist", expected: "hard TB2 environment diagnosis" },
  { benchmark: "tb2", task: "filter-js-from-html", skillset: "security/parser/metamorphic tests", expected: "TB2 false-verifier hard case" },
  { benchmark: "tb2", task: "install-windows-3.11", skillset: "emulation/legacy OS infra", expected: "TB2 infra-sensitive hard case" },
  { benchmark: "swe", task: "instance_flipt-io__flipt-c12967bc73fdf02054cf3ef8498c05e25f0a18c0", skillset: "go repo patch/debug/test", expected: "SWE-Pro hard pinned flipt probe" },
  { benchmark: "swe", taskPattern: "instance_ansible__ansible", skillset: "python repo patch/test", expected: "SWE-Pro Ansible family" },
  { benchmark: "swe", taskPattern: "instance_qutebrowser__qutebrowser", skillset: "python/qt repo patch/test", expected: "SWE-Pro qutebrowser family" },
  { benchmark: "swe", taskPattern: "instance_internetarchive__openlibrary", skillset: "django/openlibrary repo patch/test", expected: "SWE-Pro OpenLibrary family" },
  { benchmark: "swe", taskPattern: "instance_NodeBB__NodeBB", skillset: "node repo patch/test", expected: "SWE-Pro NodeBB family" },
];

function parseJsonl(path) {
  const rows = [];
  let invalid = 0;
  if (!existsSync(path)) return { rows, invalid, missing: true };
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      invalid += 1;
    }
  }
  return { rows, invalid, missing: false };
}

function writeCsv(path, rows) {
  const headers = [
    "row_type",
    "benchmark",
    "task",
    "skillset",
    "proof_status",
    "attempts",
    "honest_wins",
    "latest_ts",
    "latest_oracle",
    "fresh_clean",
    "members_worked",
    "candidates",
    "mesh_delivered",
    "forged_count",
    "source_commit",
    "gap_owner",
    "gap_detail",
    "producer_proof_status",
    "readiness_status",
    "evidence",
    "next_action",
  ];
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, [
    headers.map(csvEscape).join(","),
    ...rows.map((row) => headers.map((header) => csvEscape(row[header])).join(",")),
  ].join("\n") + "\n");
}

function taskKey(row) {
  return String(row && (row.task || row.taskId || row.id) || "");
}

function cleanTask(row) {
  return taskKey(row).replace(/^(tb2|swe|arc):/, "");
}

function benchRows(rows, benchmark) {
  return rows.filter((row) => String(row && row.benchmark || "").toLowerCase() === benchmark);
}

function rowsForTarget(rows, target) {
  return rows.filter((row) => {
    if (String(row && row.benchmark || "").toLowerCase() !== target.benchmark) return false;
    const task = cleanTask(row);
    if (target.task) return task === target.task;
    return task.startsWith(target.taskPattern);
  });
}

function latest(rows) {
  return rows.reduce((found, row) => String(row.ts || "") >= String(found && found.ts || "") ? row : found, null);
}

function latestHonestSolveRow(rows) {
  return latest((rows || []).filter((row) => isHonestSolve(row)));
}

function latestNonPassAfterHonestWin(row, wins, targetRows = []) {
  if (!row || wins <= 0 || isHonestSolve(row)) return false;
  const latestWin = latestHonestSolveRow(targetRows);
  if (!latestWin) return false;
  return String(row.ts || "") >= String(latestWin.ts || "");
}

function uniqueCount(rows, predicate = () => true) {
  const set = new Set();
  for (const row of rows) {
    if (!predicate(row)) continue;
    const task = cleanTask(row);
    if (task) set.add(task);
  }
  return set.size;
}

function latestRoleEvidenceQuality(auditRows, row) {
  return classifyTaskCellRoleEvidence(auditRows, {
    benchmark: row && row.benchmark,
    task: row && cleanTask(row),
    beforeTs: row && row.ts,
  });
}

function latestCandidateAuditSnapshot(auditRows, row) {
  if (!row) return null;
  let found = null;
  const bench = String(row.benchmark || "").toLowerCase();
  const task = cleanTask(row);
  const before = String(row.ts || "");
  for (const audit of auditRows) {
    if (!audit || audit.kind !== "candidate-audit-snapshot") continue;
    if (String(audit.benchmark || "").toLowerCase() !== bench) continue;
    if (cleanTask(audit) !== task) continue;
    if (before && String(audit.ts || "") > before) continue;
    found = audit;
  }
  return found && found.snapshot ? found.snapshot : null;
}

function producerChainForTarget(auditRows, ledgerRows, target, row) {
  const task = row ? cleanTask(row) : String(target.task || "").replace(/\*+$/, "");
  if (!task) return null;
  return buildProducerProofChainProof({
    auditRows,
    ledgerRows,
  }, {
    benchmark: target.benchmark,
    task,
    team: row && row.team !== undefined ? String(row.team) : "",
  });
}

function statusFor(row, wins, roleQuality = null, targetRows = []) {
  if (!row) return "NO_ATTEMPT";
  if (wins > 0 && !latestNonPassAfterHonestWin(row, wins, targetRows)) return "PASS_HONEST_SOLVE";
  if (wins > 0) {
    if (String(row.oracle || "").toLowerCase() === "skip") return "LATEST_SKIP_AFTER_HONEST_WIN";
    if (String(row.oracle || "").toLowerCase() === "fail") return "LATEST_FAIL_AFTER_HONEST_WIN";
    return "LATEST_NONPASS_AFTER_HONEST_WIN";
  }
  if (String(row.oracle || "").toLowerCase() === "skip") return "SKIP_INFRA_OR_WALL";
  if (String(row.oracle || "").toLowerCase() === "fail") {
    if (roleQuality && roleQuality.quality === "timeout-finalized-artifact") return "FAIL_EXECUTION_WITH_TIMEOUT_FINALIZER";
    if (roleQuality && roleQuality.quality === "timeout-fallback-only") return "FAIL_EXECUTION_WITH_TIMEOUT_TEAM";
    return Number(row.membersWorked) >= 8 ? "FAIL_EXECUTION_WITH_TEAM" : "FAIL_EXECUTION";
  }
  return "ATTEMPTED_UNKNOWN";
}

function gapOwnerFor(row, wins, roleQuality = null, producerChain = null, targetRows = []) {
  if (!row) return "attempt-missing";
  if (wins > 0 && !latestNonPassAfterHonestWin(row, wins, targetRows)) return "baseline-pass";
  if (wins > 0) return "benchmark-regression/latest-nonpass";
  const oracle = String(row.oracle || "").toLowerCase();
  const reason = reasonSample(row).toLowerCase();
  const chainStatus = String(producerChain && producerChain.proofStatus || "");
  if (chainStatus === "BLOCKED_BY_CANDIDATE_READINESS") return "producer-proof-chain/candidate-oracle-readiness";
  if (oracle === "skip" && /wall|timeout|rotation/.test(reason)) return "runtime-timebox/task-cell-scheduler";
  if (oracle === "skip") return "candidate-oracle-readiness";
  if (roleQuality && /timeout/.test(roleQuality.quality || "")) return "task-cell-scheduler/delegate-discipline";
  if (chainStatus === "PASS_PRODUCER_CHAIN_WITH_ORACLE_GAP") return "solver-quality/execution-oracle";
  if (oracle === "fail" && Number(row.membersWorked || 0) >= 8) return "solver-quality/team-candidate";
  if (oracle === "fail") return "solver-quality/candidate";
  return "unknown";
}

function gapDetailFor(row, wins, roleQuality = null, producerChain = null, targetRows = []) {
  if (!row) return "no ledger row for hard target";
  if (wins > 0 && !latestNonPassAfterHonestWin(row, wins, targetRows)) return "fresh honest solve exists; keep as regression baseline";
  if (wins > 0) {
    const win = latestHonestSolveRow(targetRows);
    return "historical honest wins exist, but latest row is non-pass after latest win at " + (win?.ts || "unknown");
  }
  const chainStatus = String(producerChain && producerChain.proofStatus || "");
  if (chainStatus === "BLOCKED_BY_CANDIDATE_READINESS") {
    return "latest selected heavy candidate was not producer-verified; priorVerifiedChain=" + Boolean(producerChain && producerChain.hadPriorVerifiedChain);
  }
  if (chainStatus === "PASS_PRODUCER_CHAIN_WITH_ORACLE_GAP") {
    return "producer proof selected a verified candidate, but oracle did not pass";
  }
  if (roleQuality && /timeout/.test(roleQuality.quality || "")) {
    return "role evidence quality=" + roleQuality.quality + " complete=" + roleQuality.complete + " timeout=" + roleQuality.timeout;
  }
  return reasonSample(row) || "hard probe did not reach pass@1";
}

function nextActionFor(target, row, wins, roleQuality = null, producerChain = null, targetRows = []) {
  const owner = gapOwnerFor(row, wins, roleQuality, producerChain, targetRows);
  if (wins > 0 && !latestNonPassAfterHonestWin(row, wins, targetRows)) return "use as fresh baseline and compare future source/genome versions";
  if (wins > 0) return "rerun the latest failing instance as a focused hard probe and compare against the historical honest-win baseline";
  if (owner === "producer-proof-chain/candidate-oracle-readiness") {
    return "force producer-proof auto-smoke before readiness and require selected candidate readiness=verified";
  }
  if (owner === "runtime-timebox/task-cell-scheduler") {
    return "increase role wall or fix scheduler/delegation so producer proof completes before task-cell wall";
  }
  if (roleQuality && roleQuality.quality === "timeout-finalized-artifact") {
    return "inspect finalizer artifact quality and improve the role so it completes before timeout";
  }
  if (roleQuality && roleQuality.quality === "timeout-fallback-only") {
    return "increase role wall or fix delegation so at least one role completes with real artifact evidence before oracle";
  }
  if (owner === "solver-quality/execution-oracle" || owner === "solver-quality/team-candidate") {
    return target.benchmark === "tb2"
      ? "improve task-specific solver artifact; proof and oracle path are working but candidate is wrong"
      : "improve patch substance; adapter and verification path are working but candidate is wrong";
  }
  return target.benchmark === "tb2"
    ? "rerun with active organs and require discriminating verifier/tool evidence before oracle"
    : "rerun with active organs and require mesh discussion plus patch-quality evidence before oracle";
}

function reasonSample(row) {
  return String(row && row.reason || "").replace(/\s+/g, " ").trim().slice(0, 180);
}

function candidateAuditEvidence(snapshot) {
  if (!snapshot) return "candidateAudit=none";
  const accepted = (Array.isArray(snapshot.candidates) ? snapshot.candidates : []).filter((c) => c && c.acceptedForOracle);
  const first = accepted[0] || null;
  const kinds = Object.entries(snapshot.kinds || {}).map(([k, v]) => k + ":" + v).join("|") || "none";
  const proof = first && first.workContainerProof;
  const proofPaths = proof && Array.isArray(proof.meaningfulPaths)
    ? proof.meaningfulPaths.slice(0, 4).join("|")
    : "";
  return [
    "candidateAudit=" + snapshot.source,
    "accepted=" + snapshot.acceptedCount + "/" + snapshot.candidateCount,
    "kinds=" + kinds,
    first ? "acceptedBy=" + first.by : "",
    first ? "acceptedKind=" + first.kind : "",
    first ? "acceptedNote=" + String(first.note || "").slice(0, 80) : "",
    first ? "acceptedExcerpt=" + String(first.excerpt || "").replace(/\s+/g, " ").slice(0, 120) : "",
    proof ? "acceptedProof=" + (proof.ok ? "ok" : "fail") + ":" + String(proof.reason || "").slice(0, 80) : "",
    proof ? "acceptedMeaningfulPaths=" + proofPaths : "",
    proof ? "acceptedChangedPathCount=" + String(proof.changedPathCount || 0) : "",
  ].filter(Boolean).join(" ");
}

function summaryRows(rows) {
  const board = honestScoreboard(rows).byBenchmark || {};
  return ["arc", "tb2", "swe"].map((benchmark) => {
    const bench = board[benchmark] || {};
    const br = benchRows(rows, benchmark);
    const latestRow = latest(br);
    return {
      row_type: "benchmark-summary",
      benchmark,
      task: "*",
      skillset: "aggregate",
      proof_status: Number(bench.distinctHonestSolved || 0) > 0 ? "HAS_HONEST_WINS" : "NO_HONEST_WINS",
      attempts: bench.distinctAttempted || uniqueCount(br),
      honest_wins: bench.distinctHonestSolved || 0,
      latest_ts: latestRow?.ts || "",
      latest_oracle: latestRow?.oracle || "",
      fresh_clean: "",
      members_worked: "",
      candidates: "",
      mesh_delivered: "",
      forged_count: "",
      source_commit: latestRow?.sourceCommit || "",
      gap_owner: "",
      gap_detail: "",
      producer_proof_status: "",
      readiness_status: "",
      evidence: (bench.officialMetric || benchmark + "-pass@1") + "; rawSolvedRows=" + (bench.rawSolvedRows || 0) + "; inflatedBy=" + (bench.inflatedBy || 0),
      next_action: benchmark === "arc" ? "keep as background baseline" : "prove fresh post-activation win on a pinned hard task",
    };
  });
}

function targetRows(rows, auditRows) {
  return hardTargets.map((target) => {
    const targetRows = rowsForTarget(rows, target);
    const row = latest(targetRows);
    const wins = uniqueCount(targetRows, (item) => isHonestSolve(item));
    const freshClean = row ? row.fresh === true && row.recalled !== true && row.memorySeeded !== true : false;
    const task = target.task || (
      latestNonPassAfterHonestWin(row, wins, targetRows)
        ? cleanTask(row)
        : target.taskPattern + "*"
    );
    const roleQuality = latestRoleEvidenceQuality(auditRows, row);
    const candidateAudit = latestCandidateAuditSnapshot(auditRows, row);
    const producerChain = producerChainForTarget(auditRows, rows, target, row);
    return {
      row_type: "hard-probe",
      benchmark: target.benchmark,
      task,
      skillset: target.skillset,
      proof_status: statusFor(row, wins, roleQuality, targetRows),
      attempts: uniqueCount(targetRows),
      honest_wins: wins,
      latest_ts: row?.ts || "",
      latest_oracle: row?.oracle || "",
      fresh_clean: row ? String(freshClean) : "",
      members_worked: row?.membersWorked ?? "",
      candidates: row?.candidates ?? "",
      mesh_delivered: row?.meshDelivered ?? "",
      forged_count: Array.isArray(row?.forged) ? row.forged.length : "",
      source_commit: row?.sourceCommit || "",
      gap_owner: gapOwnerFor(row, wins, roleQuality, producerChain, targetRows),
      gap_detail: gapDetailFor(row, wins, roleQuality, producerChain, targetRows),
      producer_proof_status: producerChain?.proofStatus || "",
      readiness_status: producerChain?.readinessStatus ? producerChain.readinessStatus + "/" + producerChain.readinessAction : "",
      evidence: row
        ? "expected=" + target.expected + "; roleEvidence=" + roleQuality.quality + " complete=" + roleQuality.complete + " timeout=" + roleQuality.timeout + " finalized=" + roleQuality.finalized + "; producerProof=" + (producerChain?.proofStatus || "") + " readiness=" + (producerChain?.readinessStatus || "") + "/" + (producerChain?.readinessAction || "") + " priorVerified=" + Boolean(producerChain?.hadPriorVerifiedChain) + "; " + candidateAuditEvidence(candidateAudit) + "; " + reasonSample(row)
        : "expected=" + target.expected + "; no ledger row",
      next_action: nextActionFor(target, row, wins, roleQuality, producerChain, targetRows),
    };
  });
}

function repairProgressRows(rows, auditRows, repairRows) {
  return hardTargets.map((target) => {
    const targetRows = rowsForTarget(rows, target);
    const row = latest(targetRows);
    const wins = uniqueCount(targetRows, (item) => isHonestSolve(item));
    const task = target.task || (row ? cleanTask(row) : target.taskPattern + "*");
    const proof = buildPostOracleRepairProgressProof({
      ledgerRows: rows,
      auditRows,
      repairRows,
    }, {
      benchmark: target.benchmark,
      task,
    });
    return {
      row_type: "repair-progress",
      benchmark: target.benchmark,
      task,
      skillset: "post-oracle repair loop",
      proof_status: proof.proofStatus,
      attempts: proof.oracleAttempts,
      honest_wins: wins,
      latest_ts: proof.latestTs || row?.ts || "",
      latest_oracle: proof.latestOracle || row?.oracle || "",
      fresh_clean: "",
      members_worked: row?.membersWorked ?? "",
      candidates: row?.candidates ?? "",
      mesh_delivered: row?.meshDelivered ?? "",
      forged_count: Array.isArray(row?.forged) ? row.forged.length : "",
      source_commit: row?.sourceCommit || "",
      gap_owner: proof.gapOwner,
      gap_detail: proof.gapDetail,
      producer_proof_status: "",
      readiness_status: "",
      evidence: "expected=" + target.expected + "; " + renderPostOracleRepairProgressEvidence(proof),
      next_action: proof.nextAction,
    };
  });
}

const parsed = parseJsonl(ledgerPath);
const rows = parsed.rows;
const auditParsed = parseJsonl(auditPath);
const repairParsed = parseJsonl(repairContractPath);
const output = [
  ...summaryRows(rows),
  ...targetRows(rows, auditParsed.rows),
  ...repairProgressRows(rows, auditParsed.rows, repairParsed.rows),
];

if (process.argv.includes("--write")) writeCsv(outputPath, output);

const failures = [];
const notes = [];
const gaps = output.filter((row) => row.row_type === "hard-probe" && !/^PASS_/.test(row.proof_status));
if (parsed.missing) notes.push("runtime gap: ledger missing: " + ledgerPath);
if (auditParsed.missing) notes.push("runtime gap: audit ledger missing: " + auditPath);
if (parsed.invalid) failures.push("invalid ledger rows=" + parsed.invalid);
if (auditParsed.invalid) failures.push("invalid audit rows=" + auditParsed.invalid);
if (!repairParsed.missing && repairParsed.invalid) failures.push("invalid post-oracle repair contract rows=" + repairParsed.invalid);
if (!benchRows(rows, "tb2").length) notes.push("runtime gap: no TB2 ledger rows");
if (!benchRows(rows, "swe").length) notes.push("runtime gap: no SWE ledger rows");
if (process.argv.includes("--write")) notes.push("wrote " + outputPath.replace(repo + "/", ""));

console.log("[rsi-benchmark-quality-proof] rows=" + output.length + " hardGaps=" + gaps.length + " failures=" + failures.length);
for (const note of notes) console.log("  ok " + note);
for (const row of output.filter((item) => item.row_type === "benchmark-summary")) {
  console.log("  " + row.benchmark + " honest=" + row.honest_wins + "/" + row.attempts + " latest=" + row.latest_oracle);
}
if (gaps.length) console.log("  hard probe gaps: " + gaps.map((row) => row.benchmark + ":" + row.task + "=" + row.proof_status).join(", "));
for (const failure of failures) console.log("  FAIL " + failure);
process.exitCode = failures.length || (strictRuntime && gaps.length) ? 1 : 0;

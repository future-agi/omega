#!/usr/bin/env node
// post-oracle-repair-progress - prove whether a failed oracle run is repaired on the next retry.
//
// This component is read-only. It compares execution-oracle rows with
// post-oracle repair context/plan rows. It does not weaken acceptance gates or
// claim a solve; it only separates "no retry", "same failure repeated", and
// "failure signature changed but still not solved".

import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { extractPublicFailureSignals } from "./post-oracle-repair-plan.mjs";

export const POST_ORACLE_REPAIR_PROGRESS_PROTOCOL = "omega-post-oracle-repair-progress/v0";

function clean(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function cleanTask(row = {}) {
  return clean(row.task || row.taskId || row.id, 240).replace(/^(tb2|swe|arc):/, "");
}

function benchOf(row = {}) {
  return clean(row.benchmark, 80).toLowerCase();
}

function tsOf(row = {}) {
  return String(row.ts || "");
}

function hashText(value = "") {
  return createHash("sha256").update(String(value || "")).digest("hex").slice(0, 16);
}

export function oracleFailureSignature({ benchmark = "", task = "", reason = "" } = {}) {
  const signals = extractPublicFailureSignals(reason).join(" | ") || clean(reason, 800);
  const basis = [clean(benchmark, 80), clean(task, 240), signals].join(":");
  return hashText(basis);
}

function oracleRowsFor(ledgerRows = [], { benchmark = "", task = "" } = {}) {
  const bench = clean(benchmark, 80).toLowerCase();
  const taskId = clean(task, 240);
  return (Array.isArray(ledgerRows) ? ledgerRows : [])
    .filter((row) => row && benchOf(row) === bench && cleanTask(row) === taskId)
    .filter((row) => ["pass", "fail", "skip"].includes(String(row.oracle || "").toLowerCase()))
    .sort((a, b) => tsOf(a).localeCompare(tsOf(b)));
}

function auditRowsFor(auditRows = [], kind, { benchmark = "", task = "" } = {}) {
  const bench = clean(benchmark, 80).toLowerCase();
  const taskId = clean(task, 240);
  return (Array.isArray(auditRows) ? auditRows : [])
    .filter((row) => row && row.kind === kind && benchOf(row) === bench && cleanTask(row) === taskId)
    .sort((a, b) => tsOf(a).localeCompare(tsOf(b)));
}

function repairRowsFor(repairRows = [], { benchmark = "", task = "" } = {}) {
  const bench = clean(benchmark, 80).toLowerCase();
  const taskId = clean(task, 240);
  return (Array.isArray(repairRows) ? repairRows : [])
    .filter((row) => row && row.kind === "post-oracle-repair-plan" && benchOf(row) === bench && cleanTask(row) === taskId)
    .sort((a, b) => tsOf(a).localeCompare(tsOf(b)));
}

function between(rows, startTs, endTs = "") {
  return rows.filter((row) => tsOf(row) > startTs && (!endTs || tsOf(row) <= endTs));
}

function rowSignature(row = {}) {
  return oracleFailureSignature({
    benchmark: row.benchmark,
    task: cleanTask(row),
    reason: row.reason,
  });
}

function publicSignals(row = {}) {
  return extractPublicFailureSignals(row.reason).slice(0, 4).join(" | ");
}

export function buildPostOracleRepairProgressProof({
  ledgerRows = [],
  auditRows = [],
  repairRows = [],
} = {}, target = {}) {
  const benchmark = clean(target.benchmark, 80).toLowerCase();
  const task = clean(target.task || target.taskId, 240);
  const oracleRows = oracleRowsFor(ledgerRows, { benchmark, task });
  const contexts = auditRowsFor(auditRows, "post-oracle-repair-context", { benchmark, task });
  const auditPlans = auditRowsFor(auditRows, "post-oracle-repair-plan", { benchmark, task });
  const durablePlans = repairRowsFor(repairRows, { benchmark, task });
  const plans = durablePlans.length ? durablePlans : auditPlans;
  const latestOracle = oracleRows[oracleRows.length - 1] || null;
  const latestFail = [...oracleRows].reverse().find((row) => String(row.oracle || "").toLowerCase() === "fail") || null;

  const base = {
    protocol: POST_ORACLE_REPAIR_PROGRESS_PROTOCOL,
    benchmark,
    task,
    oracleAttempts: oracleRows.length,
    planCount: plans.length,
    contextCount: contexts.length,
    latestTs: latestOracle ? tsOf(latestOracle) : "",
    latestOracle: latestOracle ? String(latestOracle.oracle || "") : "",
    previousTs: "",
    previousOracle: "",
    previousSignature: "",
    latestSignature: latestFail ? rowSignature(latestFail) : "",
    signatureChanged: false,
    previousSignals: "",
    latestSignals: latestFail ? publicSignals(latestFail) : "",
    proofStatus: "NO_ORACLE_ATTEMPT",
    gapOwner: "post-oracle-repair/no-oracle",
    gapDetail: "no oracle row exists for this target",
    nextAction: "run a focused hard probe until an oracle row exists",
  };

  if (!oracleRows.length) return base;
  if (!latestFail) {
    if (latestOracle && String(latestOracle.oracle || "").toLowerCase() === "pass") {
      return {
        ...base,
        latestSignature: "",
        proofStatus: "PASS_REPAIR_OR_BASELINE_SOLVE",
        gapOwner: "baseline-pass",
        gapDetail: "latest oracle row is pass",
        nextAction: "keep as regression baseline and compare future repair attempts",
      };
    }
    return {
      ...base,
      proofStatus: "NO_FAILED_ORACLE_TO_REPAIR",
      gapOwner: "post-oracle-repair/no-fail",
      gapDetail: "latest rows do not include a failed oracle",
      nextAction: "no repair loop needed until an oracle fail appears",
    };
  }

  let latestTransition = null;
  for (let i = 0; i < oracleRows.length; i += 1) {
    const prev = oracleRows[i];
    if (String(prev.oracle || "").toLowerCase() !== "fail") continue;
    const next = oracleRows.slice(i + 1).find((row) => ["pass", "fail"].includes(String(row.oracle || "").toLowerCase()));
    if (!next) continue;
    const ctx = between(contexts, tsOf(prev), tsOf(next));
    if (!ctx.length) continue;
    latestTransition = { prev, next, contexts: ctx };
  }

  if (!latestTransition) {
    if (latestOracle && String(latestOracle.oracle || "").toLowerCase() === "pass" && tsOf(latestOracle) > tsOf(latestFail)) {
      return {
        ...base,
        latestTs: tsOf(latestOracle),
        latestOracle: "pass",
        latestSignature: "",
        proofStatus: "PASS_BASELINE_WITHOUT_REPAIR_CONTEXT",
        gapOwner: "baseline-pass",
        gapDetail: "latest oracle row is pass, but no same-task repair-context transition was needed or visible",
        nextAction: "keep as regression baseline; post-oracle repair proof applies only after the next same-task fail",
      };
    }
    const ctxAfterFail = between(contexts, tsOf(latestFail));
    const planAfterFail = between(plans, tsOf(latestFail));
    if (ctxAfterFail.length) {
      return {
        ...base,
        latestTs: tsOf(latestFail),
        proofStatus: "REPAIR_CONTEXT_PENDING_ORACLE",
        gapOwner: "post-oracle-repair/pending-oracle",
        gapDetail: "repair context was injected after the latest fail but no later oracle row exists yet",
        nextAction: "rerun or continue until the repair-context attempt reaches oracle",
      };
    }
    if (planAfterFail.length || plans.length) {
      return {
        ...base,
        latestTs: tsOf(latestFail),
        proofStatus: "REPAIR_PLAN_PENDING_CONTEXT",
        gapOwner: "post-oracle-repair/pending-context",
        gapDetail: "repair plan exists but a later same-task repair-context run has not reached member prompts",
        nextAction: "rerun the same hard target and require audit:post-oracle-repair-context before role work",
      };
    }
    return {
      ...base,
      latestTs: tsOf(latestFail),
      proofStatus: "REPAIR_MISSING_PLAN_WITH_SOLVE_GAP",
      gapOwner: "post-oracle-repair/missing-plan",
      gapDetail: "oracle failed but no same-task repair plan/context is visible",
      nextAction: "fix post-oracle repair plan persistence before retrying solver quality",
    };
  }

  const prev = latestTransition.prev;
  const next = latestTransition.next;
  const prevSig = rowSignature(prev);
  const nextSig = String(next.oracle || "").toLowerCase() === "fail" ? rowSignature(next) : "";
  const changed = !!nextSig && prevSig !== nextSig;
  const nextPass = String(next.oracle || "").toLowerCase() === "pass";
  if (nextPass) {
    return {
      ...base,
      latestTs: tsOf(next),
      latestOracle: "pass",
      previousTs: tsOf(prev),
      previousOracle: "fail",
      previousSignature: prevSig,
      latestSignature: "",
      signatureChanged: true,
      previousSignals: publicSignals(prev),
      latestSignals: "",
      proofStatus: "PASS_REPAIR_TO_SOLVE",
      gapOwner: "baseline-pass",
      gapDetail: "same-task repair context was followed by an oracle pass",
      nextAction: "use this task as a post-oracle repair regression baseline",
    };
  }
  return {
    ...base,
    latestTs: tsOf(next),
    latestOracle: String(next.oracle || ""),
    previousTs: tsOf(prev),
    previousOracle: "fail",
    previousSignature: prevSig,
    latestSignature: nextSig,
    signatureChanged: changed,
    previousSignals: publicSignals(prev),
    latestSignals: publicSignals(next),
    proofStatus: changed ? "PASS_REPAIR_DELTA_WITH_SOLVE_GAP" : "REPAIR_REPEATED_FAILURE_WITH_SOLVE_GAP",
    gapOwner: changed ? "post-oracle-repair/solver-quality" : "post-oracle-repair/repeated-failure",
    gapDetail: changed
      ? "repair context changed the oracle failure signature but the task still did not pass"
      : "repair context reached a later oracle but repeated the same public failure signature",
    nextAction: changed
      ? "feed the new failure signature into the next repair attempt; solver quality remains the bottleneck"
      : "increase repair specificity: require roles to target the exact repeated public failure signal",
  };
}

export function renderPostOracleRepairProgressEvidence(proof = {}) {
  return [
    "protocol=" + POST_ORACLE_REPAIR_PROGRESS_PROTOCOL,
    "oracleAttempts=" + (proof.oracleAttempts || 0),
    "plans=" + (proof.planCount || 0),
    "contexts=" + (proof.contextCount || 0),
    proof.previousTs ? "previous=" + proof.previousTs + ":" + proof.previousOracle + ":" + proof.previousSignature : "",
    proof.latestTs ? "latest=" + proof.latestTs + ":" + proof.latestOracle + ":" + proof.latestSignature : "",
    "signatureChanged=" + Boolean(proof.signatureChanged),
    proof.previousSignals ? "previousSignals=" + proof.previousSignals : "",
    proof.latestSignals ? "latestSignals=" + proof.latestSignals : "",
  ].filter(Boolean).join("; ");
}

export function runPostOracleRepairProgressSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass += 1;
    else {
      fail += 1;
      console.error("[post-oracle-repair-progress] FAIL " + name);
    }
  };
  const ledgerRows = [
    { ts: "2026-01-01T00:00:00.000Z", benchmark: "tb2", task: "install", oracle: "fail", reason: "FAILED test_a - AssertionError: old" },
    { ts: "2026-01-01T00:10:00.000Z", benchmark: "tb2", task: "install", oracle: "fail", reason: "FAILED test_b - AssertionError: new" },
  ];
  const auditRows = [
    { ts: "2026-01-01T00:05:00.000Z", kind: "post-oracle-repair-context", benchmark: "tb2", task: "install" },
    { ts: "2026-01-01T00:10:00.001Z", kind: "post-oracle-repair-plan", benchmark: "tb2", task: "install" },
  ];
  const changed = buildPostOracleRepairProgressProof({ ledgerRows, auditRows }, { benchmark: "tb2", task: "install" });
  ok("changed failure is delta with solve gap", changed.proofStatus === "PASS_REPAIR_DELTA_WITH_SOLVE_GAP" && changed.signatureChanged);
  ok("evidence renders context count", /contexts=1/.test(renderPostOracleRepairProgressEvidence(changed)));
  const repeated = buildPostOracleRepairProgressProof({
    ledgerRows: [
      { ts: "2026-01-01T00:00:00.000Z", benchmark: "swe", task: "i1", oracle: "fail", reason: "not PASSED test_x" },
      { ts: "2026-01-01T00:10:00.000Z", benchmark: "swe", task: "i1", oracle: "fail", reason: "not PASSED test_x" },
    ],
    auditRows: [{ ts: "2026-01-01T00:05:00.000Z", kind: "post-oracle-repair-context", benchmark: "swe", task: "i1" }],
  }, { benchmark: "swe", task: "i1" });
  ok("same failure is repeated gap", repeated.proofStatus === "REPAIR_REPEATED_FAILURE_WITH_SOLVE_GAP" && !repeated.signatureChanged);
  const pending = buildPostOracleRepairProgressProof({
    ledgerRows: [{ ts: "2026-01-01T00:00:00.000Z", benchmark: "tb2", task: "x", oracle: "fail", reason: "FAILED test" }],
    auditRows: [{ ts: "2026-01-01T00:00:01.000Z", kind: "post-oracle-repair-plan", benchmark: "tb2", task: "x" }],
  }, { benchmark: "tb2", task: "x" });
  ok("plan without retry is pending context", pending.proofStatus === "REPAIR_PLAN_PENDING_CONTEXT");
  const solved = buildPostOracleRepairProgressProof({
    ledgerRows: [
      { ts: "2026-01-01T00:00:00.000Z", benchmark: "tb2", task: "y", oracle: "fail", reason: "FAILED test" },
      { ts: "2026-01-01T00:10:00.000Z", benchmark: "tb2", task: "y", oracle: "pass", reason: "ok" },
    ],
    auditRows: [{ ts: "2026-01-01T00:05:00.000Z", kind: "post-oracle-repair-context", benchmark: "tb2", task: "y" }],
  }, { benchmark: "tb2", task: "y" });
  ok("repair-to-pass is proven", solved.proofStatus === "PASS_REPAIR_TO_SOLVE");
  console.log("[post-oracle-repair-progress-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runPostOracleRepairProgressSelftest() ? 0 : 1;
}

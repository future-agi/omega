#!/usr/bin/env node
// controlled-utility-evolution - epoch-gated evaluator evolution.
//
// RQGM lesson applied to Omega: an evaluator/reviewer may evolve, but the
// utility criterion must be fixed inside an epoch. At an epoch boundary a
// challenger evaluator can replace the incumbent only on anchor evidence; then
// evaluator-dependent utility records from the displaced criterion are erased
// so stale scores cannot drive later promotion.

import { fileURLToPath } from "node:url";
import { wilsonInterval } from "./genome-evolution.mjs";

export const CONTROLLED_UTILITY_EVOLUTION_PROTOCOL = "omega-controlled-utility-evolution/v0";

const LEARNED_UTILITY_SOURCES = new Set([
  "learned-evaluator",
  "agent-judge",
  "reviewer",
  "code-reviewer",
  "auxiliary-evaluator",
]);

function clean(value, max = 240) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function evidence(value = {}) {
  const successes = Math.max(0, Math.floor(Number(value && value.successes) || 0));
  const trials = Math.max(0, Math.floor(Number(value && value.trials) || 0));
  return { successes: Math.min(successes, trials || successes), trials };
}

function rate(ev) {
  return ev.trials > 0 ? ev.successes / ev.trials : 0;
}

function asSet(values = []) {
  return values instanceof Set ? values : new Set(Array.isArray(values) ? values.map(String) : []);
}

function learnedUtilitySource(value) {
  return LEARNED_UTILITY_SOURCES.has(clean(value, 80).toLowerCase());
}

export function createUtilityEpoch({
  epochId = "",
  evaluatorId = "",
  criterionVersion = "",
  startedAt = "",
  reason = "epoch-start",
} = {}) {
  const id = clean(epochId || ("utility-epoch-" + Date.now()), 120);
  const evaluator = clean(evaluatorId, 160);
  const criterion = clean(criterionVersion || evaluator || id, 160);
  return {
    protocol: CONTROLLED_UTILITY_EVOLUTION_PROTOCOL,
    epochId: id,
    evaluatorId: evaluator,
    criterionVersion: criterion,
    startedAt: clean(startedAt || new Date(0).toISOString(), 80),
    reason: clean(reason, 200),
    fixedWithinEpoch: true,
  };
}

export function utilityAnchorLowerBound(anchorEvidence = {}, { z = 1.64 } = {}) {
  const ev = evidence(anchorEvidence);
  const ci = wilsonInterval(ev.successes, ev.trials, Number(z) || 1.64);
  return {
    protocol: CONTROLLED_UTILITY_EVOLUTION_PROTOCOL,
    successes: ev.successes,
    trials: ev.trials,
    rate: rate(ev),
    lowerBound: ci.lo,
    upperBound: ci.hi,
    z: Number(z) || 1.64,
  };
}

export function evaluatorPromotionDecision({
  incumbent = {},
  challenger = {},
  incumbentSolved = null,
  challengerSolved = null,
  minAnchorTrials = 8,
  z = 1.64,
  margin = 0,
  maxAnchorRegressions = 0,
} = {}) {
  const inc = evidence(incumbent.anchor || incumbent);
  const ch = evidence(challenger.anchor || challenger);
  const incId = clean(incumbent.evaluatorId || incumbent.id || "incumbent", 160);
  const chId = clean(challenger.evaluatorId || challenger.id || "challenger", 160);
  const minTrials = Math.max(1, Math.floor(Number(minAnchorTrials) || 8));
  if (inc.trials < minTrials || ch.trials < minTrials) {
    return {
      protocol: CONTROLLED_UTILITY_EVOLUTION_PROTOCOL,
      promote: false,
      verdict: "insufficient-anchor-evidence",
      reason: "need >=" + minTrials + " anchor trials for incumbent and challenger",
      incumbent: { evaluatorId: incId, ...utilityAnchorLowerBound(inc, { z }) },
      challenger: { evaluatorId: chId, ...utilityAnchorLowerBound(ch, { z }) },
    };
  }

  const incBound = utilityAnchorLowerBound(inc, { z });
  const chBound = utilityAnchorLowerBound(ch, { z });
  const champSet = asSet(incumbentSolved);
  const challSet = asSet(challengerSolved);
  const hasTaskSets = champSet.size > 0 || challSet.size > 0;
  const regressions = hasTaskSets ? [...champSet].filter((task) => !challSet.has(task)) : [];
  const newAnchorWins = hasTaskSets ? [...challSet].filter((task) => !champSet.has(task)) : [];
  const regressionOk = regressions.length <= Math.max(0, Math.floor(Number(maxAnchorRegressions) || 0));
  const clearsAnchor = chBound.lowerBound > incBound.rate + Math.max(0, Number(margin) || 0);
  const promote = clearsAnchor && regressionOk;
  return {
    protocol: CONTROLLED_UTILITY_EVOLUTION_PROTOCOL,
    promote,
    verdict: promote ? "promote-evaluator" : (regressionOk ? "hold-evaluator" : "reject-anchor-regression"),
    reason: promote
      ? "challenger evaluator lower-bound anchor utility clears incumbent anchor rate"
      : (!regressionOk
          ? "challenger regresses " + regressions.length + " incumbent anchor task(s)"
          : "challenger lower-bound anchor utility does not clear incumbent anchor rate"),
    incumbent: { evaluatorId: incId, ...incBound },
    challenger: { evaluatorId: chId, ...chBound },
    margin: Math.max(0, Number(margin) || 0),
    regressions,
    newAnchorWins,
  };
}

export function selectiveUtilityErasure(records = [], {
  replacedEvaluatorIds = [],
  retainedEvaluatorIds = [],
  nextCriterionVersion = "",
} = {}) {
  const replaced = new Set((Array.isArray(replacedEvaluatorIds) ? replacedEvaluatorIds : [replacedEvaluatorIds]).map((x) => clean(x, 160)).filter(Boolean));
  const retainedIds = new Set((Array.isArray(retainedEvaluatorIds) ? retainedEvaluatorIds : [retainedEvaluatorIds]).map((x) => clean(x, 160)).filter(Boolean));
  const nextCriterion = clean(nextCriterionVersion, 160);
  const kept = [];
  const dropped = [];
  for (const row of Array.isArray(records) ? records : []) {
    const source = clean(row && (row.utilitySource || row.source || row.kind), 80).toLowerCase();
    const evaluatorId = clean(row && row.evaluatorId, 160);
    const criterion = clean(row && row.criterionVersion, 160);
    const learned = learnedUtilitySource(source);
    const dependsOnReplaced = learned && evaluatorId && replaced.has(evaluatorId);
    const staleCriterion = learned && nextCriterion && criterion && criterion !== nextCriterion && !retainedIds.has(evaluatorId);
    const erase = dependsOnReplaced || staleCriterion;
    const out = { ...row, erasureReason: erase ? (dependsOnReplaced ? "displaced-evaluator" : "stale-criterion") : "" };
    if (erase) dropped.push(out);
    else kept.push(out);
  }
  return {
    protocol: CONTROLLED_UTILITY_EVOLUTION_PROTOCOL,
    kept,
    dropped,
    keptCount: kept.length,
    droppedCount: dropped.length,
  };
}

export function controlledUtilityTransition({
  currentEpoch = {},
  incumbent = {},
  challenger = {},
  records = [],
  nextEpochId = "",
  nextCriterionVersion = "",
  ...opts
} = {}) {
  const decision = evaluatorPromotionDecision({ incumbent, challenger, ...opts });
  if (!decision.promote) {
    return {
      protocol: CONTROLLED_UTILITY_EVOLUTION_PROTOCOL,
      promoted: false,
      decision,
      epoch: currentEpoch,
      erasure: { protocol: CONTROLLED_UTILITY_EVOLUTION_PROTOCOL, kept: records, dropped: [], keptCount: records.length, droppedCount: 0 },
    };
  }
  const nextEvaluatorId = clean(challenger.evaluatorId || challenger.id || "challenger", 160);
  const oldEvaluatorId = clean(incumbent.evaluatorId || incumbent.id || "incumbent", 160);
  const epoch = createUtilityEpoch({
    epochId: nextEpochId || (clean(currentEpoch.epochId || "utility", 80) + "+1"),
    evaluatorId: nextEvaluatorId,
    criterionVersion: nextCriterionVersion || nextEvaluatorId,
    reason: "evaluator-promoted",
  });
  const erasure = selectiveUtilityErasure(records, {
    replacedEvaluatorIds: [oldEvaluatorId],
    retainedEvaluatorIds: [nextEvaluatorId],
    nextCriterionVersion: epoch.criterionVersion,
  });
  return {
    protocol: CONTROLLED_UTILITY_EVOLUTION_PROTOCOL,
    promoted: true,
    decision,
    epoch,
    erasure,
  };
}

export function runControlledUtilityEvolutionSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, condition) => {
    if (condition) pass += 1;
    else {
      fail += 1;
      console.error("[controlled-utility-evolution-selftest] FAIL " + name);
    }
  };

  const epoch = createUtilityEpoch({ epochId: "e0", evaluatorId: "reviewer-a", criterionVersion: "review-v1" });
  ok("epoch fixes evaluator and criterion", epoch.fixedWithinEpoch && epoch.evaluatorId === "reviewer-a" && epoch.criterionVersion === "review-v1");

  const promote = evaluatorPromotionDecision({
    incumbent: { evaluatorId: "reviewer-a", anchor: { successes: 10, trials: 30 } },
    challenger: { evaluatorId: "reviewer-b", anchor: { successes: 27, trials: 30 } },
    minAnchorTrials: 8,
  });
  ok("clear anchor improvement promotes evaluator", promote.promote === true && promote.verdict === "promote-evaluator");

  const thin = evaluatorPromotionDecision({
    incumbent: { evaluatorId: "a", anchor: { successes: 1, trials: 2 } },
    challenger: { evaluatorId: "b", anchor: { successes: 2, trials: 2 } },
    minAnchorTrials: 8,
  });
  ok("thin anchor evidence holds", thin.verdict === "insufficient-anchor-evidence");

  const regression = evaluatorPromotionDecision({
    incumbent: { evaluatorId: "a", anchor: { successes: 20, trials: 30 } },
    challenger: { evaluatorId: "b", anchor: { successes: 27, trials: 30 } },
    incumbentSolved: ["t1", "t2"],
    challengerSolved: ["t2", "t3"],
  });
  ok("anchor regression blocks replacement", regression.verdict === "reject-anchor-regression" && regression.promote === false);

  const rows = [
    { id: "gt", utilitySource: "ground-truth", evaluatorId: "", criterionVersion: "official", score: 1 },
    { id: "old", utilitySource: "learned-evaluator", evaluatorId: "reviewer-a", criterionVersion: "review-v1", score: 1 },
    { id: "new", utilitySource: "learned-evaluator", evaluatorId: "reviewer-b", criterionVersion: "review-v2", score: 1 },
  ];
  const erasure = selectiveUtilityErasure(rows, { replacedEvaluatorIds: ["reviewer-a"], retainedEvaluatorIds: ["reviewer-b"], nextCriterionVersion: "review-v2" });
  ok("selective erasure drops only displaced evaluator rows", erasure.keptCount === 2 && erasure.droppedCount === 1 && erasure.dropped[0].id === "old");

  const transition = controlledUtilityTransition({
    currentEpoch: epoch,
    incumbent: { evaluatorId: "reviewer-a", anchor: { successes: 10, trials: 30 } },
    challenger: { evaluatorId: "reviewer-b", anchor: { successes: 27, trials: 30 } },
    records: rows,
    nextCriterionVersion: "review-v2",
  });
  ok("transition promotes and erases old evaluator utility", transition.promoted && transition.epoch.evaluatorId === "reviewer-b" && transition.erasure.droppedCount === 1);

  console.log("[controlled-utility-evolution-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runControlledUtilityEvolutionSelftest() ? 0 : 1;
}

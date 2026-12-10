// society-mutation-actuator - pure paired-eval gate for queued society changes.
//
// This component does not edit source and does not run benchmarks. It defines
// the actuation contract Matrix must satisfy after a queued genome mutation is
// turned into a source-patch lineage: parent evidence, child evidence, syntax /
// smoke / regression checks, and a clear promote/reject decision.

import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { SOCIETY_MUTATION_PROTOCOL } from "./society-mutation-queue.mjs";

export const SOCIETY_MUTATION_ACTUATION_PROTOCOL = "omega-society-mutation-actuation/v0";

function cleanText(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function hash(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 20);
}

function taskKeysFromRecord(record, evalTasks = []) {
  const keys = [];
  for (const k of evalTasks || []) if (cleanText(k, 180)) keys.push(cleanText(k, 180));
  if (record && record.taskKey && !keys.includes(record.taskKey)) keys.push(cleanText(record.taskKey, 180));
  return keys.slice(0, 20);
}

export function buildSocietyMutationActuationPlan({
  record = null,
  parentGenome = null,
  sourceProposalId = "",
  evalTasks = [],
  parentCommand = "",
  childCommand = "",
  minDelta = 0.0025,
} = {}) {
  if (!record || record.protocol !== SOCIETY_MUTATION_PROTOCOL) return null;
  const tasks = taskKeysFromRecord(record, evalTasks);
  const p = record.proposal || {};
  const id = "socact-" + hash({
    mutationId: record.id,
    architectureFingerprint: record.architectureFingerprint || record.genomeFingerprint,
    operator: p.operator,
    target: p.target,
    tasks,
  });
  return {
    protocol: SOCIETY_MUTATION_ACTUATION_PROTOCOL,
    id,
    mutationId: cleanText(record.id, 160),
    status: "planned",
    sourceProposalId: cleanText(sourceProposalId, 180) || null,
    operator: cleanText(p.operator, 80),
    target: cleanText(p.target, 180),
    parent: {
      genomeId: cleanText(record.genomeId || (parentGenome && parentGenome.id), 180),
      architectureFingerprint: cleanText(record.architectureFingerprint || record.genomeFingerprint || (parentGenome && parentGenome.architectureFingerprint), 80),
      instanceFingerprint: cleanText(record.instanceFingerprint || (parentGenome && parentGenome.instanceFingerprint), 80),
    },
    child: {
      sourceProposalId: cleanText(sourceProposalId, 180) || null,
      architectureFingerprint: null,
      instanceFingerprint: null,
    },
    pairedEval: {
      tasks,
      parentCommand: cleanText(parentCommand, 500) || "run current Matrix parent on the same task slice",
      childCommand: cleanText(childCommand, 500) || "run child source lineage on the same task slice",
      metric: "cost-normalized pass@1 plus no-regression smoke",
      minDelta: Number(minDelta) || 0,
    },
    requiredEvidence: [
      "source patch proposal references mutationId",
      "node --check for touched modules",
      "component selftests for touched modules",
      "omega-org smoke or narrower canary",
      "paired parent-vs-child task slice with no fresh-counter inflation",
    ],
    decisionRule: "promotable iff syntaxOk && smokeOk && noRegression && childScore-parentScore >= minDelta",
  };
}

export function scoreSocietyMutationEvaluation({
  plan = null,
  parentScore = null,
  childScore = null,
  syntaxOk = false,
  smokeOk = false,
  noRegression = false,
  sourceProposalId = "",
  notes = "",
  ts = null,
} = {}) {
  // Missing evidence (including null) is not an observed zero score.
  const parent = typeof parentScore === "number" ? parentScore : NaN;
  const child = typeof childScore === "number" ? childScore : NaN;
  const delta = Number.isFinite(parent) && Number.isFinite(child) ? child - parent : null;
  const minDelta = Number(plan && plan.pairedEval && plan.pairedEval.minDelta) || 0;
  const linkedSourceProposalId = cleanText(sourceProposalId || (plan && plan.sourceProposalId), 180) || null;
  const sourceProposalOk = !!linkedSourceProposalId;
  const numericOk = delta != null && delta >= minDelta;
  const gateOk = sourceProposalOk && !!syntaxOk && !!smokeOk && !!noRegression && numericOk;
  return {
    protocol: SOCIETY_MUTATION_ACTUATION_PROTOCOL,
    id: "soceval-" + hash({ planId: plan && plan.id, sourceProposalId, parentScore, childScore, syntaxOk, smokeOk, noRegression }),
    ts: ts || new Date().toISOString(),
    mutationId: cleanText(plan && plan.mutationId, 160),
    actuationPlanId: cleanText(plan && plan.id, 160),
    sourceProposalId: linkedSourceProposalId,
    parentScore: Number.isFinite(parent) ? parent : null,
    childScore: Number.isFinite(child) ? child : null,
    delta: delta == null ? null : Number(delta.toFixed(6)),
    minDelta,
    syntaxOk: !!syntaxOk,
    smokeOk: !!smokeOk,
    noRegression: !!noRegression,
    sourceProposalOk,
    gateOk,
    status: gateOk ? "promotable" : "rejected",
    notes: cleanText(notes, 1000),
  };
}

export function promotionEvidenceFromSocietyMutationRows(rows = [], {
  sourceProposalId = "",
  mutationId = "",
} = {}) {
  const wantedSource = cleanText(sourceProposalId, 180);
  const wantedMutation = cleanText(mutationId, 160);
  for (const row of (Array.isArray(rows) ? rows : []).slice().reverse()) {
    if (!row || row.protocol !== SOCIETY_MUTATION_PROTOCOL || !row.evaluation) continue;
    if (wantedMutation && row.id !== wantedMutation) continue;
    const ev = row.evaluation || {};
    const sourceId = cleanText(ev.sourceProposalId || (row.sourceProposalEvidence && row.sourceProposalEvidence.proposalId) || (row.actuationPlan && row.actuationPlan.sourceProposalId), 180);
    if (wantedSource && sourceId !== wantedSource) continue;
    const parent = typeof ev.parentScore === "number" ? ev.parentScore : NaN;
    const child = typeof ev.childScore === "number" ? ev.childScore : NaN;
    const rawDelta = ev.delta;
    const delta = rawDelta == null || rawDelta === "" ? null : Number(rawDelta);
    const paired = row.pairedEvaluation || null;
    const pairedCoverageOk = !paired || paired.coverageOk !== false;
    const noRegression = ev.noRegression === true && pairedCoverageOk;
    const usable = row.status === "promotable" &&
      ev.gateOk === true &&
      ev.sourceProposalOk === true &&
      ev.syntaxOk === true &&
      ev.smokeOk === true &&
      noRegression &&
      Number.isFinite(parent) &&
      Number.isFinite(child);
    return {
      found: true,
      usable,
      mutationId: row.id,
      status: cleanText(row.status, 60),
      evaluationId: cleanText(ev.id, 160),
      sourceProposalId: sourceId || null,
      beforeFitness: Number.isFinite(parent) ? parent : null,
      afterFitness: Number.isFinite(child) ? child : null,
      delta: Number.isFinite(delta) ? delta : null,
      minDelta: Number.isFinite(Number(ev.minDelta)) ? Number(ev.minDelta) : 0,
      noRegression,
      syntaxOk: ev.syntaxOk === true,
      smokeOk: ev.smokeOk === true,
      gateOk: ev.gateOk === true,
      paired: !!paired,
      coverageOk: pairedCoverageOk,
      evaluatedAt: cleanText(row.evaluatedAt || ev.ts || row.ts, 80),
    };
  }
  return {
    found: false,
    usable: false,
    mutationId: wantedMutation || null,
    sourceProposalId: wantedSource || null,
    reason: "no society mutation evaluation found for source proposal",
  };
}

export function renderSocietyMutationActuationPrompt(record, plan = null) {
  const p = record && record.proposal || {};
  const actualPlan = plan || buildSocietyMutationActuationPlan({ record });
  if (!record || !actualPlan) return "";
  return [
    "Actuate society mutation " + record.id + " through a child source lineage.",
    "Patch target: operator=" + cleanText(p.operator, 80) + " target=" + cleanText(p.target, 180) + ".",
    "Do not claim success from self-report. Produce a source patch, run syntax/selftests/smoke, then run paired parent-vs-child evaluation on: " + actualPlan.pairedEval.tasks.join(", ") + ".",
    "Promotion rule: " + actualPlan.decisionRule + ".",
    "Record parentScore, childScore, syntaxOk, smokeOk, and noRegression before promotion.",
  ].join(" ");
}

export function runSocietyMutationActuatorSelftest() {
  let pass = 0, fail = 0; const log = [];
  const ok = (name, cond) => { if (cond) { pass++; log.push("  ok " + name); } else { fail++; log.push("  FAIL " + name); } };
  const record = { protocol: SOCIETY_MUTATION_PROTOCOL, id: "socmut-a", genomeId: "sg", architectureFingerprint: "arch", instanceFingerprint: "inst", taskKey: "arc:x", proposal: { operator: "role.mutate", target: "role:lead" } };
  const plan = buildSocietyMutationActuationPlan({ record, evalTasks: ["arc:y"], minDelta: 0.1 });
  ok("plan is built with mutation id", plan && plan.mutationId === "socmut-a");
  ok("plan keeps record task in eval slice", plan.pairedEval.tasks.includes("arc:x") && plan.pairedEval.tasks.includes("arc:y"));
  ok("evaluation rejects missing gates", scoreSocietyMutationEvaluation({ plan, parentScore: 0.4, childScore: 0.8, syntaxOk: true, smokeOk: false, noRegression: true }).status === "rejected");
  ok("evaluation rejects missing source proposal", scoreSocietyMutationEvaluation({ plan, parentScore: 0.4, childScore: 0.55, syntaxOk: true, smokeOk: true, noRegression: true }).status === "rejected");
  const goodEval = scoreSocietyMutationEvaluation({ plan, sourceProposalId: "src-test", parentScore: 0.4, childScore: 0.55, syntaxOk: true, smokeOk: true, noRegression: true });
  ok("evaluation promotes positive gated delta with source proposal", goodEval.status === "promotable");
  const promoEvidence = promotionEvidenceFromSocietyMutationRows([{ ...record, status: goodEval.status, evaluation: goodEval, pairedEvaluation: { coverageOk: true } }], { sourceProposalId: "src-test" });
  ok("promotion evidence maps mutation eval to source fitness", promoEvidence.usable === true && promoEvidence.beforeFitness === 0.4 && promoEvidence.afterFitness === 0.55);
  const badEvidence = promotionEvidenceFromSocietyMutationRows([{ ...record, status: "promotable", evaluation: goodEval, pairedEvaluation: { coverageOk: false } }], { sourceProposalId: "src-test" });
  ok("promotion evidence rejects missing paired coverage", badEvidence.usable === false);
  ok("prompt includes paired evaluation", /paired parent-vs-child/.test(renderSocietyMutationActuationPrompt(record, plan)));
  console.log("[society-mutation-actuator-selftest] " + pass + " pass / " + fail + " fail");
  console.log(log.join("\n"));
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSocietyMutationActuatorSelftest() ? 0 : 1;
}

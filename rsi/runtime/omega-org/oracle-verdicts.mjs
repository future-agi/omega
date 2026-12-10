// oracle-verdicts - the grade decisions of the oracle router (C3b step 2a).
//
// The runner's oracle router (oracle-router.mjs) used to compare candidates with the reference data in the runner
// process, where every editable module is loaded too. The comparisons now live here, and only the grading service
// (rsi/runtime/grading-service.mjs) imports this module, from the pinned base commit's read-only checkout. The router
// keeps the orchestration: it runs candidate programs, shapes answers, calls models for the no-gold path, writes ledgers
// and memory, and asks the service for every decision below.
//
// The service holds the reference for each task (registered at load time under a handle, see task-reference.mjs):
//   arc      { benchmark:"arc", id, train:[{input,output}], testOutputs:[grid|null] }
//   gaia     { benchmark:"gaia", id, gold }                 gold null: the task has no gold (test split)
//   finance  { benchmark:"finance", id, gold:[...], rubric:[...] }
// Every function takes the resolved reference and returns a JSON-safe result. The comparisons, the oracle ids, the
// verify-by-execution routing and the error shapes are the ones oracle-router.mjs used before; nothing is weakened.
// A non-passing result never carries the reference: verifyByExecution's evidence names the gold, so the gold is removed
// from the evidence of any result that did not pass (the router only ever returned evidence for a pass), and no FAIL
// reason names a reference value (finance-verdict.mjs redacts the proxy's missing figures, ruling 55).
// No grade kind hands reference data out of the service: the finance-judge-rubric kind, which gave the opt-in finance
// shadow judge its rubric, was removed with that judge (C3b 2a follow-up, ruling 55).

import { OracleUnavailableError, verifyByExecution } from "../../components/verify-by-execution.mjs";
import { arcGridsMatch, arcTrainReproduced, gaiaScore } from "./benchmark-graders.mjs";
import { financeVerdict } from "./finance-verdict.mjs";

export const ORACLE_VERDICTS_PROTOCOL = "omega-oracle-verdicts/v1";

function withoutReference(verdict) {
  if (!verdict || verdict.pass || !verdict.evidence || typeof verdict.evidence !== "object") return verdict;
  const { gold, ...evidence } = verdict.evidence;
  return { ...verdict, evidence };
}

// ARC, step 1: does the program reproduce ALL train outputs? (the producer's own correctness gate, execution-grounded)
export function arcTrainVerdict({ reference, trainOut }) {
  const train = reference && Array.isArray(reference.train) ? reference.train : [];
  return { trainPass: arcTrainReproduced(train, trainOut) };
}

// ARC, step 2: the held-out test outputs, routed through verifyByExecution (organ #1) with a `gold` oracle whose gold is
// the reference test outputs. PASS only ever comes with the comparison's EvidenceTrace. Fail-closed: when reality cannot
// be consulted the verdict is pass:false with the error kind (errorDetail adds the message, as the member path did).
export async function arcTestVerdict({ reference, task, got, oracleId, errorDetail = false }) {
  const goldGrids = reference && Array.isArray(reference.testOutputs) ? reference.testOutputs : [];
  let verdict;
  try {
    verdict = await verifyByExecution(task, got, { id: oracleId, kind: "gold", gold: goldGrids, eq: arcGridsMatch });
  } catch (e) {
    const unavailable = e instanceof OracleUnavailableError;
    verdict = { pass: false, evidence: errorDetail
      ? { kind: unavailable ? "oracle-unavailable" : "verify-error", error: String(e && e.message).slice(0, 120) }
      : { kind: unavailable ? "oracle-unavailable" : "verify-error" } };
  }
  return withoutReference(verdict);
}

// GAIA: grade EVERY answered candidate against the gold; the FIRST exact match wins (gaiaScore, the official scorer).
// answers: [{ answer }] in the order the router would grade them (already shaped by the runner).
export async function gaiaVerdict({ reference, task, answers }) {
  if (!reference || reference.gold == null) return { noGold: true };
  const list = Array.isArray(answers) ? answers : [];
  for (let index = 0; index < list.length; index += 1) {
    const submittedAnswer = String(list[index] && list[index].answer);
    const v = await verifyByExecution(task, submittedAnswer, { id: "gaia:gold:" + task.id, kind: "gold", gold: reference.gold, eq: (got, gold) => gaiaScore(got, gold) });
    if (v.pass) return { pass: true, index, oracleId: v.oracleId, evidence: v.evidence };
  }
  return { pass: false };
}

// FINANCE: the official Vals import first, then the opt-in numeric proxy against the gold figures (finance-verdict.mjs).
export function financeTaskVerdict({ reference, task, candidates, options = {} }) {
  return financeVerdict(task, candidates, {
    gold: reference ? reference.gold : null,
    officialResultsFile: String(options.officialResultsFile || ""),
    allowLocalProxy: options.allowLocalProxy === true,
    trustOfficialWithoutOutput: options.trustOfficialWithoutOutput === true,
  });
}

export const GRADE_KINDS = Object.freeze({
  "arc-train": arcTrainVerdict,
  "arc-test": arcTestVerdict,
  gaia: gaiaVerdict,
  finance: financeTaskVerdict,
});

// From a brief to a first run: the brief becomes a runnable app, its first-run eval suite and
// simulation run on the offline echo model, a stricter suite shows what echo cannot do, and the
// results become one readiness verdict for handing the prototype on.
import {
  createAgentBuilderFirstRunEvalSuite,
  createOmegaAppFromBrief,
  createOmegaNoUiPrototypeReadiness,
  createProviderFromModel,
  firstRunEvidencePacket
} from "@omega/core";
import { BRIEF } from "./smallest.ts";

export async function main(live = process.env.OMEGA_LIVE_MODEL) {
  const created = createOmegaAppFromBrief(BRIEF, {
    id: "filings_analyst",
    bundle: false,
    ...(live !== undefined ? { model: live, providers: [createProviderFromModel(live)] } : {})
  });
  const answer = await created.app.run("What did the latest filing say about revenue?");
  console.log(`agent ${created.agent.spec.id} on ${created.agent.spec.model}: ${answer.content}`);

  const wiring = await created.app.evaluate(created.evalSuite);
  const strictSuite = createAgentBuilderFirstRunEvalSuite(created.plan, {
    id: "filings_analyst-strict",
    expectedOutputContains: "Sources:"
  });
  const strict = await created.app.evaluate(strictSuite);
  const rehearsal = await created.app.simulate(created.simulationScenario);
  console.log(`wiring suite: ${wiring.passedCases}/${wiring.caseResults.length} passed`);
  console.log(`strict suite: ${strict.passedCases}/${strict.caseResults.length} passed`);
  console.log(`rehearsal: ${rehearsal.passedTurns}/${rehearsal.turnResults.length} turns passed`);

  const receipt = (passed: boolean, id: string) =>
    ({ status: passed ? "passed" : "failed", evidenceRefs: [id] });
  const packet = firstRunEvidencePacket({
    evalResult: receipt(strict.passed, strict.id),
    simulationResult: receipt(rehearsal.passed, rehearsal.id)
  });
  const refs = packet.receipts;
  const readiness = createOmegaNoUiPrototypeReadiness({
    generatedAt: "2026-09-27T00:00:00.000Z",
    gates: [
      { id: "first-run-eval", required: true, status: strict.passed ? "passed" : "failed",
        summary: `${strict.passedCases}/${strict.caseResults.length} judged cases passed`,
        evidenceRefs: refs.evalResult.evidenceRefs },
      { id: "first-run-rehearsal", required: true, status: rehearsal.passed ? "passed" : "failed",
        summary: `${rehearsal.passedTurns} rehearsal turns passed`,
        evidenceRefs: refs.simulationResult.evidenceRefs },
      { id: "live-model", required: false, status: live !== undefined ? "passed" : "missing",
        summary: live !== undefined ? `ran on ${live}` : "not yet run on a real model",
        evidenceRefs: [] }
    ]
  });
  console.log(`readiness: ${readiness.status}`);
  for (const blocker of readiness.blockers) console.log(`  blocker: ${blocker}`);
  return { created, wiring, strict, rehearsal, packet, readiness };
}

if (process.argv[1] === import.meta.filename) await main();

// Production "Communication evals", complex example: score a real multi-team run, evolve the team's
// communication protocol from what failed, keep it as a reviewed policy, promote it, and hold the
// next run to it. The run is the society tree of "lessons travel mid-run" (Shared state).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileWorkflowCommunicationPolicyStore, createRuntimeSessionCommunicationEvalProofReceipt,
  evaluateRuntimeSessionCommunication, planWorkflowCommunicationProtocolEvolution
} from "@omega/core";
import { runTeams } from "../lessons/lessons.ts";

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const { tree, traceEvents } = await runTeams(model); // (1)
  const at = "2026-09-27T12:00:00.000Z";
  const scored = evaluateRuntimeSessionCommunication({
    sessionId: tree.runId, traceEvents, evaluatedAt: at
  });
  console.log(`run scored ${scored.score.toFixed(2)}: ` +
    `${scored.failedJudges.map((judge) => judge.kind.replace("workflow.agent.", "")).join(", ")}`);

  const evolution = planWorkflowCommunicationProtocolEvolution({ // (2)
    evalResults: [scored.workflowEvalResult],
    protocolId: "tax-migration-comms", workflowId: "tax-migration",
    reviewerId: "platform-lead", ownerId: "payments-lead", generatedAt: at
  });
  for (const action of evolution.learningActions) {
    console.log(`  ${action.stage}: ${action.action}`);
  }
  console.log(`gates: ${evolution.governanceGates.map((gate) => gate.id).join(", ")}`);
  console.log(`rehearsal cases: ${evolution.rehearsalEvalCases.length}`);

  const store = new FileWorkflowCommunicationPolicyStore( // (3)
    join(mkdtempSync(join(tmpdir(), "omega-protocol-")), "policies.json")
  );
  const createInput = evolution.materialization?.createInput;
  if (!evolution.ready || createInput === undefined) throw new Error(evolution.reasons.join("; "));
  const accepted = await store.save(createInput);
  const promoted = await store.promote(accepted.id, { // (4)
    reviewerId: "platform-lead", reviewNotes: "rehearsed on the migration trace", releaseId: "2.4"
  });
  const change = `${accepted.status} -> ${promoted.status}`;
  console.log(`policy ${promoted.policyId} v${promoted.version}: ${change}`);

  const held = evaluateRuntimeSessionCommunication({ // (5)
    sessionId: tree.runId, traceEvents, communicationProfile: promoted.profile, evaluatedAt: at
  });
  const receipt = createRuntimeSessionCommunicationEvalProofReceipt(held, { generatedAt: at });
  console.log(`same run under the promoted policy: score ${held.score}, receipt ${receipt.status}`);
  for (const action of held.nextActions.filter((next) => next.startsWith("fix:"))) {
    console.log(`  ${action.slice(0, 96)}`);
  }
  return { scored, evolution, accepted, promoted, held, receipt, store };
}

if (process.argv[1] === import.meta.filename) await main();

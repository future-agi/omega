// Production "Communication evals", the options of planWorkflowCommunicationProtocolEvolution:
// strictness sets how far the evolved profile tightens, minEvidenceCount how much failed evidence
// a plan needs, and baseProfile, workflowId, policyStatus and requireGovernanceReview shape the
// policy it plans.
import {
  createAgentInteractionEvent, createAgentMessage, evaluateRuntimeSessionCommunication,
  planWorkflowCommunicationProtocolEvolution, type TraceEvent
} from "@omega/core";

export async function main() {
  const at = "2026-09-27T12:00:00.000Z";
  const lead = { id: "lead", kind: "agent" as const, agentId: "lead" };
  const worker = { id: "worker", kind: "agent" as const, agentId: "worker" };
  const messages = [1, 2, 3, 4].map((n) => createAgentMessage({
    from: lead, to: worker, intent: "request", content: `Status of the export? (${n})`
  }));
  const reply = createAgentMessage({ from: worker, to: lead, intent: "response", content: "Done" });
  messages.push(reply);
  const traceEvents: TraceEvent[] = messages
    .map((message) => createAgentInteractionEvent("agent.message.sent", { message }))
    .map(({ id, kind, timestamp, ...data }) => ({
      id, kind, timestamp, traceId: "export-trace", runId: "export-run",
      data: JSON.parse(JSON.stringify(data))
    }));
  const scored = evaluateRuntimeSessionCommunication({ // (1)
    sessionId: "export-session", traceEvents, evaluatedAt: at
  });
  const evalResults = [scored.workflowEvalResult];
  console.log(`failed: ${scored.failedJudges.map((judge) => judge.kind).join(", ")}`);

  const baseProfile = { id: "export-comms", maxFanout: 3 }; // (2)
  const profiles = (["conservative", "balanced", "aggressive"] as const).map((strictness) => {
    const plan = planWorkflowCommunicationProtocolEvolution({
      evalResults, baseProfile, strictness, reviewerId: "platform-lead", generatedAt: at // (3)
    });
    const profile = plan.adaptation?.profile;
    console.log(`${strictness.padEnd(12)} ${profile?.id}: ` +
      `events per route <= ${profile?.maxTopologyEventsPerRoute}, ` +
      `fan-out <= ${profile?.maxTopologyFanout}, density <= ${profile?.maxTopologyDensity}`);
    return { strictness, plan };
  });

  const needsFive = planWorkflowCommunicationProtocolEvolution({
    evalResults, reviewerId: "platform-lead", minEvidenceCount: 5, generatedAt: at // (4)
  });
  console.log(`minEvidenceCount 5: ready ${needsFive.ready}; ${needsFive.reasons.join("; ")}`);
  const noReviewer = planWorkflowCommunicationProtocolEvolution({ evalResults, generatedAt: at });
  console.log(`no reviewer: ready ${noReviewer.ready}; ${noReviewer.reasons.join("; ")}`);

  const selfServe = planWorkflowCommunicationProtocolEvolution({
    evalResults, workflowId: "nightly-export", releaseId: "2.5", generatedAt: at,
    policyStatus: "promoted", requireGovernanceReview: false, // (5)
    metadata: { team: "data-platform" }
  });
  const input = selfServe.materialization?.createInput;
  console.log(`review not required: ready ${selfServe.ready}, protocol ${selfServe.protocolId}, ` +
    `status ${input?.status}, release ${input?.releaseId}, team ${input?.metadata?.["team"]}`);
  return { scored, profiles, needsFive, noReviewer, selfServe };
}

if (process.argv[1] === import.meta.filename) await main();

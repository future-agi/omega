// Production "Communication evals", smallest working example: score how two agents talked in one
// session from its trace events, and turn the verdict into a proof receipt.
import {
  createAgentInteractionEvent, createAgentMessage, createAgentTask, createContextLease,
  createRuntimeSessionCommunicationEvalProofReceipt, evaluateRuntimeSessionCommunication,
  type TraceEvent
} from "@omega/core";

export async function main() {
  const lead = { id: "lead", kind: "agent" as const, agentId: "lead" };
  const worker = { id: "worker", kind: "agent" as const, agentId: "worker" };
  const lease = createContextLease({
    issuer: lead, holder: worker, permissions: ["read"], refs: [{ kind: "file", id: "invoice.ts" }]
  });
  const task = createAgentTask({
    from: lead, to: worker, objective: "Round totals to cents", status: "accepted"
  });
  const reply = createAgentMessage({ from: worker, to: lead, intent: "response", content: "Done" });
  const events = [ // (1)
    createAgentInteractionEvent("agent.context_lease.created", { contextLease: lease }),
    createAgentInteractionEvent("agent.task.delegated", { task }),
    createAgentInteractionEvent("agent.message.sent", { message: reply })
  ];
  const traceEvents: TraceEvent[] = events.map(({ id, kind, timestamp, ...data }) => ({
    id, kind, timestamp, traceId: "billing-trace", runId: "billing-run",
    data: JSON.parse(JSON.stringify(data))
  }));

  const result = evaluateRuntimeSessionCommunication({ // (2)
    sessionId: "billing-session", traceEvents, evaluatedAt: "2026-09-27T12:00:00.000Z"
  });
  const receipt = createRuntimeSessionCommunicationEvalProofReceipt(result, { // (3)
    generatedAt: "2026-09-27T12:00:00.000Z"
  });
  console.log(`passed: ${result.passed}, score ${result.score}`);
  for (const judge of result.judgeResults) {
    console.log(`  ${judge.passed ? "pass" : "FAIL"} ${judge.kind}`);
  }
  const checks = receipt.checks.length;
  console.log(`review: ${result.review.status}; receipt: ${receipt.status}, ${checks} checks`);
  return { result, receipt };
}

if (process.argv[1] === import.meta.filename) await main();

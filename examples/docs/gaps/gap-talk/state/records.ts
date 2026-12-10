// Orchestration "Shared state", the communication records: a lead leases context to a worker,
// delegates a task with a budget and expected evidence, the worker commits and delivers, and a
// small society deliberates and decides. Written as trace events, the records summarise into peers,
// routes and counts that the communication evals read.
import {
  createAgentCommitment, createAgentDeliberationContribution, createAgentInteractionEvent,
  createAgentMessage, createAgentNegotiationMove, createAgentSociety, createAgentSocietyDecision,
  createAgentTask, createContextLease, summarizeCommunicationTrace, type AgentInteractionEvent,
  type TraceEvent
} from "@omega/core";

export async function main() {
  const lead = { id: "lead", kind: "agent" as const, agentId: "lead" };
  const worker = { id: "worker", kind: "agent" as const, agentId: "worker" };
  const critic = { id: "critic", kind: "agent" as const, agentId: "critic" };

  const lease = createContextLease({ // (1)
    issuer: lead, holder: worker, permissions: ["read", "cite"], scope: "billing",
    refs: [{ kind: "file", id: "src/billing/invoice.ts" }], expiresAt: "2026-10-01T00:00:00.000Z"
  });
  const task = createAgentTask({ // (2)
    from: lead, to: worker, status: "accepted",
    objective: "Round invoice totals to cents", successCriteria: ["npm test passes"],
    budget: { maxToolCalls: 20, maxCostUsd: 0.5 }, expectedEvidence: ["test run"],
    contextLeaseIds: [lease.id]
  });
  const ask = createAgentMessage({
    from: lead, to: worker, intent: "delegation", taskId: task.id, contextRefs: [lease.id],
    content: "Please take the rounding fix; tests must pass."
  });
  const counter = createAgentNegotiationMove({ // (3)
    from: worker, to: lead, taskId: task.id, kind: "counter", terms: { maxToolCalls: 30 }
  });
  const promise = createAgentCommitment({ // (4)
    from: worker, to: lead, taskId: task.id, status: "fulfilled",
    statement: "Totals round half up to cents", evidenceRefs: ["ci:run/481"]
  });
  const society = createAgentSociety({
    id: "billing-review", purpose: "Approve billing changes",
    members: [
      { endpoint: lead, role: "owner", required: true },
      { endpoint: critic, role: "critic" }
    ],
    policy: { decisionRule: "majority", quorum: 2, requireDissentCapture: true }
  });
  const concern = createAgentDeliberationContribution({ // (5)
    societyId: society.id, topicId: "rounding", from: critic, stance: "concern",
    statement: "Half-up rounding differs from the tax office's half-even rule"
  });
  const decision = createAgentSocietyDecision({
    societyId: society.id, topicId: "rounding", question: "Ship half-up rounding?",
    status: "approved", rule: "majority", quorum: 2, participantCount: 2,
    dissentRefs: [concern.id], evidenceRefs: ["ci:run/481"]
  });

  const events: AgentInteractionEvent[] = [
    createAgentInteractionEvent("agent.context_lease.created", { contextLease: lease }),
    createAgentInteractionEvent("agent.task.delegated", { task }),
    createAgentInteractionEvent("agent.message.sent", { message: ask }),
    createAgentInteractionEvent("agent.negotiation.updated", { negotiation: counter }),
    createAgentInteractionEvent("agent.commitment.updated", { commitment: promise }),
    createAgentInteractionEvent("agent.society.formed", { society }),
    createAgentInteractionEvent("agent.society.deliberation", { deliberation: concern }),
    createAgentInteractionEvent("agent.society.decision", { decision })
  ];
  const trace: TraceEvent[] = events.map(({ id, kind, timestamp, ...data }) => ({ // (6)
    id, kind, timestamp, traceId: "billing-trace", runId: "billing-run",
    data: JSON.parse(JSON.stringify(data))
  }));
  const summary = summarizeCommunicationTrace(trace);
  const { messages, tasks, leases, commitments, negotiations, decisions } = summary.counts;
  console.log(`peers: ${summary.peers.join(", ")}`);
  const counts = { messages, tasks, leases, commitments, negotiations, decisions };
  console.log(`counts: ${JSON.stringify(counts)}`);
  const [busiest] = summary.edges;
  console.log(`busiest route: ${busiest?.from} -> ${busiest?.to}, ${busiest?.kinds.join(", ")}`);
  return { lease, task, ask, counter, promise, society, concern, decision, trace, summary };
}

if (process.argv[1] === import.meta.filename) await main();

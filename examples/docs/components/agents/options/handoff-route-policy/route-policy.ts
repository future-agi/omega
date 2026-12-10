// HandoffRoutePolicy: every field of one route. app.run and the workflow runner act on the approval, the
// budget and the context lease; the workflow runner also shapes a lease and a delegated task and records them.
import {
  agent,
  createOmega,
  createProviderFromModel,
  defineTeam,
  InMemoryTraceSink,
  type TraceEvent
} from "@omega/core";

/** The workflow edge a lease or task event belongs to, read from its metadata. */
export function edgeOf(event: TraceEvent): unknown {
  const record = (event.data.contextLease ?? event.data.task) as { metadata?: { edgeId?: string } };
  return record?.metadata?.edgeId;
}

export async function main(requireApproval = false) {
  const model = "openai:gpt-4o-mini";
  const triage = agent({
    id: "triage",
    name: "Triage",
    instructions: "Summarise the request for the security desk.",
    model,
    handoffs: ["security"],
    handoffPolicies: [
      {
        toAgentId: "security", // (1)
        requireApproval,
        purpose: "Account takeovers go to the security desk.", // (2)
        trustLevel: "trusted",
        trustDomain: "support",
        escalationAgentId: "on-call",
        metadata: { queue: "sec-1" },
        contextLease: { // (3)
          scope: "ticket:T-42",
          permissions: ["read"],
          maxRefs: 1,
          ttlMs: 60_000,
          retainable: false
        },
        budget: { maxModelCalls: 4, maxToolCalls: 2 }, // (4)
        expectedEvidence: ["incident_id"] // (5)
      }
    ]
  });
  const security = agent({
    id: "security",
    name: "Security",
    instructions: "Handle account security.",
    model
  });
  const trace = new InMemoryTraceSink();
  const app = createOmega({
    providers: [createProviderFromModel(model)],
    trace,
    agents: [triage, security]
  });

  const question = "Someone took over my account.";
  const team = defineTeam({ name: "Takeover desk", agents: [triage, security], handoff: "previous" });
  const workflow = await app.runWorkflow(team, question); // (6)
  const onRoute = (kind: string) =>
    trace.events.find((event) => event.kind === kind && edgeOf(event) === "agent-1-agent-2"); // (7)
  const lease = onRoute("agent.context_lease.created")?.data.contextLease;
  const task = onRoute("agent.task.delegated")?.data.task;

  const viaRun = await app.run("triage", question, { maxHandoffs: 1 }); // (8)
  return { spec: triage.spec, workflow, lease, task, viaRun };
}

if (process.argv[1] === import.meta.filename) await main();

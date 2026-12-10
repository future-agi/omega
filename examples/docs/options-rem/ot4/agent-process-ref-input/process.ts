// AgentProcessRefInput: createAgentProcessRef(input) builds a portable reference to the agent
// process that produced something, such as the subject of a verifier receipt.
import { createAgentProcessRef, createGroundTruthReceipt } from "@omega/core";

export function main() {
  const worker = createAgentProcessRef({
    id: " proc-7 ", // (1)
    kind: "worker", // (2)
    status: "running",
    agentId: "billing-agent",
    agentName: "Billing",
    societyId: "support-crew",
    sessionId: "ticket-4521",
    traceId: "trace-9",
    parentProcessId: "proc-1", // (3)
    host: "node-a",
    startedAt: "2026-09-25T09:00:00.000Z",
    metadata: { queue: "refunds" }
  });
  const sparse = createAgentProcessRef({ id: "proc-8", agentName: "  ", host: "" }); // (4)

  const receipt = createGroundTruthReceipt({
    subject: { kind: "memory", id: "refund-policy", processRef: worker }, // (5)
    verifier: { id: "policy-check", kind: "execution", trustTier: "strong", independent: true },
    checks: [{ id: "cites-policy", status: "passed", assertions: ["cites the policy"] }]
  });
  return { worker, sparse, receipt };
}

if (process.argv[1] === import.meta.filename) console.log(main());

// DefineTeamProtocolOptions: Handoff route policies. Each variant is checked against the same
// two-agent team run (evaluate-protocol.ts), and main returns each judge's verdict.
import type { HandoffRoutePolicy } from "@omega/core";
import { evaluateProtocol } from "../../evaluate-protocol.ts";

export async function main() {
  const route: HandoffRoutePolicy = {
    toAgentId: "writer",
    purpose: "draft the entry",
    trustLevel: "trusted",
    budget: { maxToolCalls: 5 },
    contextLease: { permissions: ["read", "cite"], maxRefs: 5 },
    expectedEvidence: ["draft"]
  };
  const noPolicy = await evaluateProtocol({ id: "changelog", requireHandoffPolicy: true }); // (1)
  const declared = await evaluateProtocol(
    {
      id: "changelog",
      requireHandoffPolicy: true,
      requireHandoffPolicyBudget: true, // (2)
      requireHandoffPolicyContextLease: true,
      requireHandoffPolicyExpectedEvidence: true
    },
    [route]
  );
  const approved = await evaluateProtocol(
    { id: "changelog", requireHandoffApprovalEnvelope: true }, // (3)
    [{ ...route, requireApproval: true }]
  );
  const bare = await evaluateProtocol({ id: "changelog", requireHandoffPolicy: true }, [
    { toAgentId: "writer", budget: { maxToolCalls: 5 } } // (4)
  ]);
  return { noPolicy, declared, approved, bare };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));

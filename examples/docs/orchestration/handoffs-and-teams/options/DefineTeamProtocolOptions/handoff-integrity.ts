// DefineTeamProtocolOptions: Handoff integrity. Each variant is checked against the same two-agent
// team run (evaluate-protocol.ts), and main returns each judge's verdict.
import { evaluateProtocol } from "../../evaluate-protocol.ts";

export async function main() {
  const intact = await evaluateProtocol({
    id: "changelog",
    minHandoffs: 1,
    requiredHandoffMetadata: ["workflowId", "edgeId"] // (1)
  });
  const missingKey = await evaluateProtocol({
    id: "changelog",
    requiredHandoffMetadata: ["ticketId"]
  });
  const noneAllowed = await evaluateProtocol({
    id: "changelog",
    minHandoffs: 0,
    maxHandoffs: 0 // (2)
  });
  const relaxed = await evaluateProtocol({
    id: "changelog",
    requireHandoffTraceRefs: false, // (3)
    requireHandoffConversationId: false,
    requireHandoffContentSummary: false,
    requireHandoffDistinctPeers: false,
    requireHandoffAgentPeers: false
  });
  return { intact, missingKey, noneAllowed, relaxed };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));

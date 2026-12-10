// DefineTeamProtocolOptions: Delegation graph. Each variant is checked against the same two-agent
// team run (evaluate-protocol.ts), and main returns each judge's verdict.
import { evaluateProtocol } from "../../evaluate-protocol.ts";

export async function main() {
  const acyclic = await evaluateProtocol({
    id: "changelog",
    maxCircularDelegationCycles: 0, // (1)
    minDelegationEdges: 1
  });
  const tooFewEdges = await evaluateProtocol({ id: "changelog", minDelegationEdges: 5 }); // (2)
  return { acyclic, tooFewEdges };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));

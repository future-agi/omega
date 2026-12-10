// DefineTeamProtocolOptions: Topology. Each variant is checked against the same two-agent team run
// (evaluate-protocol.ts), and main returns each judge's verdict.
import { evaluateProtocol } from "../../evaluate-protocol.ts";

export async function main() {
  const shaped = await evaluateProtocol({
    id: "changelog",
    minTopologyPeers: 2, // (1)
    maxTopologyPeers: 5,
    minTopologyEdges: 1,
    maxTopologyEdges: 5,
    maxTopologyDensity: 1,
    maxTopologyFanout: 2,
    maxTopologyDepth: 3,
    maxTopologyDisconnectedComponents: 0,
    maxTopologyDuplicateEdges: 0,
    maxTopologyEventsPerRoute: 5
  });
  const tooShallow = await evaluateProtocol({ id: "changelog", maxTopologyDepth: 1 }); // (2)
  const tooDense = await evaluateProtocol({ id: "changelog", maxTopologyDensity: 0.1 });
  return { shaped, tooShallow, tooDense };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));

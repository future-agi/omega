// DefineTeamProtocolOptions: Efficiency. Each variant is checked against the same two-agent team
// run (evaluate-protocol.ts), and main returns each judge's verdict.
import { evaluateProtocol } from "../../evaluate-protocol.ts";

export async function main() {
  const lean = await evaluateProtocol({
    id: "changelog",
    minUsefulInteractionRatio: 0.5, // (1)
    minCommunicationEvents: 1,
    maxCommunicationEvents: 50,
    maxRedundantMessages: 0,
    maxMessagesPerUsefulInteraction: 2
  });
  const tooChatty = await evaluateProtocol({ id: "changelog", maxCommunicationEvents: 3 }); // (2)
  return { lean, tooChatty };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));

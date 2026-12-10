// DefineTeamProtocolOptions: Messages: minMessages, maxMessages and requiredMessageIntents. Each
// variant is checked against the same two-agent team run (evaluate-protocol.ts), and main returns
// each judge's verdict.
import { evaluateProtocol } from "../../evaluate-protocol.ts";

export async function main() {
  const within = await evaluateProtocol({
    id: "changelog",
    minMessages: 1, // (1)
    maxMessages: 10,
    requiredMessageIntents: ["delegation", "handoff", "response"] // (2)
  });
  const tooFew = await evaluateProtocol({ id: "changelog", maxMessages: 2 }); // (3)
  const missingIntent = await evaluateProtocol({
    id: "changelog",
    requiredMessageIntents: ["request"]
  });
  return { within, tooFew, missingIntent };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));

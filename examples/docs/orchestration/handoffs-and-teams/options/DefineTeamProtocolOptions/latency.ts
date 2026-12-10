// DefineTeamProtocolOptions: Latency. Each variant is checked against the same two-agent team run
// (evaluate-protocol.ts), and main returns each judge's verdict.
import { evaluateProtocol } from "../../evaluate-protocol.ts";

export async function main() {
  const prompt = await evaluateProtocol({
    id: "changelog",
    maxInteractionLatencyMs: 60_000, // (1)
    minInteractionEvents: 2
  });
  const tooFewEvents = await evaluateProtocol({ id: "changelog", minInteractionEvents: 50 }); // (2)
  return { prompt, tooFewEvents };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));

// DefineTeamProtocolOptions: Coordination quality. Each variant is checked against the same
// two-agent team run (evaluate-protocol.ts), and main returns each judge's verdict.
import { evaluateProtocol } from "../../evaluate-protocol.ts";

export async function main() {
  const met = await evaluateProtocol({
    id: "changelog",
    minCoordinationQuality: 0.8, // (1)
    minMessages: 1,
    minContextLeases: 1
  });
  const missed = await evaluateProtocol({
    id: "changelog",
    minCoordinationQuality: 1,
    minCommitments: 1 // (2)
  });
  return { met, missed };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));

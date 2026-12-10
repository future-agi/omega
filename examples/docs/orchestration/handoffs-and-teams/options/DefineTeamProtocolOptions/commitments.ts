// DefineTeamProtocolOptions: Commitments. Each variant is checked against the same two-agent team
// run (evaluate-protocol.ts), and main returns each judge's verdict.
import { evaluateProtocol } from "../../evaluate-protocol.ts";

export async function main() {
  const required = await evaluateProtocol({
    id: "changelog",
    minCommitments: 1, // (1)
    commitmentStatuses: ["accepted", "active", "fulfilled"],
    requireCommitmentEvidenceRefs: true
  });
  const optional = await evaluateProtocol({
    id: "changelog",
    minCommitments: 0, // (2)
    maxCommitments: 3
  });
  return { required, optional };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));

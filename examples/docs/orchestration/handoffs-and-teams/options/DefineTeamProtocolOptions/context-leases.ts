// DefineTeamProtocolOptions: Context leases. Each variant is checked against the same two-agent
// team run (evaluate-protocol.ts), and main returns each judge's verdict.
import { evaluateProtocol } from "../../evaluate-protocol.ts";

export async function main() {
  const scoped = await evaluateProtocol({
    id: "changelog",
    minContextLeases: 2,
    requiredContextPermissions: ["read", "cite"], // (1)
    requiredContextRefKinds: ["trace"],
    requireActiveContextLeases: true
  });
  const capped = await evaluateProtocol({ id: "changelog", maxContextLeases: 1 }); // (2)
  const needsWrite = await evaluateProtocol({
    id: "changelog",
    requiredContextPermissions: ["write"]
  });
  return { scoped, capped, needsWrite };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));

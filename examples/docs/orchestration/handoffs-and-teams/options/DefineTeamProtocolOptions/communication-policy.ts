// DefineTeamProtocolOptions: Communication policy. Each variant is checked against the same
// two-agent team run (evaluate-protocol.ts), and main returns each judge's verdict.
import { evaluateProtocol } from "../../evaluate-protocol.ts";

export async function main() {
  const bounded = await evaluateProtocol({
    id: "changelog",
    maxFanout: 3, // (1)
    maxDepth: 6,
    allowedPeerIds: ["workflow:input", "planner", "writer", "workflow:final"],
    allowedDataClasses: ["public"],
    privacyClass: "internal",
    retryLimit: 1,
    maxPolicyViolations: 0,
    minPolicyInteractions: 1
  });
  const denied = await evaluateProtocol({ id: "changelog", deniedPeerIds: ["writer"] }); // (2)
  const reviewed = await evaluateProtocol({
    id: "changelog",
    requireHumanReviewFor: ["delegation"] // (3)
  });
  const tolerated = await evaluateProtocol({
    id: "changelog",
    deniedPeerIds: ["writer"],
    maxPolicyViolations: 5 // (4)
  });
  return { bounded, denied, reviewed, tolerated };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));

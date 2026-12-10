// DefineTeamProtocolOptions: Decisions and quorum. The same fields are scored on a plain team run,
// on a run whose trace holds a society's records (society-trace.ts), and with one field changed.
import {
  teamProtocol,
  workflowCommunicationOptimizationJudges,
  type DefineTeamProtocolOptions
} from "@omega/core";
import { evaluateProtocol } from "../../evaluate-protocol.ts";
import { scoreOnSociety } from "../../society-trace.ts";

export async function main() {
  const fields: DefineTeamProtocolOptions = {
    id: "changelog",
    minDecisions: 1, // (1)
    maxDecisions: 2,
    decisionStatus: "approved",
    quorum: 2,
    quorumPercent: 0.5,
    requireQuorumEvidenceRefs: true,
    requireQuorumRationale: true
  };
  const protocol = teamProtocol(fields);
  const judge = workflowCommunicationOptimizationJudges(protocol)[0]!;
  const onTeam = await evaluateProtocol(protocol); // (2)
  return {
    judge: `${judge.id} ${judge.kind} ${JSON.stringify(judge.params)}`,
    onTeam,
    onSociety: await scoreOnSociety(fields), // (3)
    changed: await scoreOnSociety({ ...fields, quorum: 4 }) // (4)
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));

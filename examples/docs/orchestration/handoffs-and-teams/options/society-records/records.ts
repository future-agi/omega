// CreateAgentSocietyInput, AgentSocietyPolicy, CreateAgentDeliberationContributionInput and
// CreateAgentSocietyDecisionInput: change one field of the council's records and read what the
// resolution check reports.
import type { JsonObject } from "@omega/core";
import { council, judgeOnSociety, member, type Council } from "../../society-trace.ts";

async function resolution(change: (records: Council) => Council) {
  const [result] = await judgeOnSociety(
    [{ kind: "workflow.agent.society_resolution", params: { requireNoWarnings: true } }],
    change(council())
  );
  type Receipt = { status: string; issues: JsonObject[] };
  const receipts = (result!.metadata?.["receipts"] ?? []) as Receipt[];
  const issues = receipts.flatMap((receipt) => receipt.issues.map((issue) => issue["code"]));
  return `${result!.passed ? "pass" : "FAIL"} ${receipts[0]?.status ?? "-"} [${issues.join(", ")}]`;
}

export async function main() {
  return {
    asRecorded: await resolution((records) => records),
    requiredMemberSilent: await resolution((records) => ({
      ...records,
      society: {
        ...records.society,
        members: [
          ...records.society.members,
          { endpoint: member("legal"), role: "legal", required: true } // (1)
        ]
      }
    })),
    policyQuorumOfFour: await resolution((records) => ({
      ...records,
      society: { ...records.society, policy: { ...records.society.policy, quorum: 4 } } // (2)
    })),
    concernNotReferenced: await resolution((records) => ({
      ...records,
      decision: { ...records.decision, dissentRefs: [], evidenceRefs: ["ci:run/5120"] } // (3)
    })),
    noRationale: await resolution((records) => {
      const { rationale: _rationale, ...decision } = records.decision;
      return { ...records, decision }; // (4)
    }),
    noConsolidation: await resolution((records) => {
      const { metadata: _metadata, ...decision } = records.decision;
      return { ...records, decision };
    })
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));

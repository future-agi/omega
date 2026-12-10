// AgentReleasePolicy: one custom release policy, applied by createAgentReleaseRecord to the same
// agent with more and more evidence attached. Each line prints the record's status and the required
// gates that have not passed.
import {
  createAgentReleaseRecord,
  createOmega,
  echoModel,
  resolveAgentReleasePolicy,
  type AgentReleaseCreateInput,
  type AgentReleasePolicy,
  type AgentReleaseRecord
} from "@omega/core";
import { summarizer, summarizerContract } from "../../summarizer.ts";

export const evalsAndSignOff: AgentReleasePolicy = {
  id: "evals-and-sign-off",
  requireEvalPass: true, // (1)
  requireDeploymentTarget: true, // (2)
  requireManualApproval: true, // (3)
  allowWarnings: false // (4)
};

export async function main() {
  const app = createOmega({ providers: [echoModel()], agents: [summarizer] });
  const input = "Ticket A-100: login fails";
  const passing = await app.evaluate({
    name: "Names the ticket",
    cases: [{ input, expectedOutputContains: "A-100" }]
  });
  const failing = await app.evaluate({
    name: "Offers a fix",
    cases: [{ input, expectedOutputContains: "clear the cache" }]
  });
  const contract = summarizerContract();

  const target = { id: "prod-eu", kind: "docker", status: "ready" } as const;
  const signOff = { id: "sign-off-1", reviewerId: "release-lead", status: "approved" } as const;
  const release = (evidence: Partial<AgentReleaseCreateInput>, policy = evalsAndSignOff) =>
    createAgentReleaseRecord({ agent: summarizer.spec, contract, policy, ...evidence }); // (5)

  const all = { evalResults: [passing], deploymentTargets: [target], approvals: [signOff] };
  const degraded = { ...all, deploymentTargets: [{ ...target, status: "degraded" as const }] };
  const planned = { ...all, deploymentTargets: [{ ...target, status: "planned" as const }] };
  const warningsAllowed = { ...evalsAndSignOff, allowWarnings: true };
  const readyTargetsOnly = { ...evalsAndSignOff, requireDeploymentReady: true }; // (6)
  const records = {
    "no evidence": release({}),
    "failing eval": release({ ...all, evalResults: [failing] }),
    "no sign-off": release({ ...all, approvals: [] }),
    "all evidence": release(all),
    "degraded target": release(degraded),
    "  with allowWarnings": release(degraded, warningsAllowed),
    "planned target": release(planned),
    "  with requireDeploymentReady": release(planned, readyTargetsOnly)
  };
  for (const [label, record] of Object.entries(records)) {
    console.log(`${label}: ${describe(record)}`);
  }
  return { resolved: resolveAgentReleasePolicy(evalsAndSignOff), records }; // (7)
}

/** The record's status, then each required gate that has not passed. */
function describe(record: AgentReleaseRecord): string {
  const open = record.gates.filter((gate) => gate.required && gate.status !== "passed");
  const gates = open.map((gate) => `${gate.id} ${gate.status}`).join(", ");
  return gates.length > 0 ? `${record.status} [${gates}]` : record.status;
}

if (process.argv[1] === import.meta.filename) await main();

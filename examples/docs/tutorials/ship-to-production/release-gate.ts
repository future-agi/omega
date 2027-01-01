// Ship to production, step 7: the release gate a CI job runs after it deploys to staging. It
// collects the evidence, lets a release policy judge it, and promotes only a ready release.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  OMEGA_AGENT_CONTRACT_POLICIES,
  ProviderRegistry,
  ToolRegistry,
  checkAgentDeploymentTarget,
  createAgentContract,
  createAgentReleaseRecord,
  createPromotedAgentReleaseRecord,
  createPromptVersion,
  createPromptVersionFromAgentSpec,
  deploymentTargetWithHealthCheck,
  evaluateAgentContractPolicy,
  type AgentDeploymentTarget,
  type AgentReleaseCreateInput,
  type AgentReleasePolicy
} from "@future-agi/omega-core";
import { supportDesk } from "./desk.ts";
import { runEvals } from "./evals.ts";
import { providerFromModel } from "./model.ts";

export const DESK_RELEASE_POLICY: AgentReleasePolicy = { // (1)
  id: "support-desk-release",
  requireContractPolicy: true,
  requirePromptVersion: true,
  requireEvalPass: true,
  requireDeploymentReady: true,
  allowWarnings: false
};

const RELEASE_CONTRACT = OMEGA_AGENT_CONTRACT_POLICIES.release;

type MoreEvidence = Partial<AgentReleaseCreateInput>;

export async function gateRelease(healthUrl: string, label: string, more: MoreEvidence = {}) {
  const desk = supportDesk();
  const spec = desk.spec;
  const tools = new ToolRegistry();
  for (const each of desk.tools) tools.register(each);
  const providers = new ProviderRegistry().register(providerFromModel(spec.model));
  const contract = createAgentContract(spec, { providers, tools }); // (2)
  const staging: AgentDeploymentTarget = {
    id: "desk-staging",
    kind: "docker",
    status: "planned",
    healthUrl
  };
  const health = await checkAgentDeploymentTarget(staging, { // (3)
    expectedBodyContains: '"status":"ok"'
  });
  return createAgentReleaseRecord({
    agent: spec,
    environment: "staging",
    label,
    policy: DESK_RELEASE_POLICY,
    contract,
    contractPolicy: evaluateAgentContractPolicy(contract, RELEASE_CONTRACT), // (4)
    promptVersions: [createPromptVersion(createPromptVersionFromAgentSpec(spec))],
    evalResults: [await runEvals()], // (5)
    deploymentTargets: [deploymentTargetWithHealthCheck(staging, health)],
    ...more // (6)
  });
}

export async function main(healthUrl: string, label: string, out = ".omega/release.json") {
  const release = await gateRelease(healthUrl, label);
  console.log(`release ${label}: ${release.status}`);
  for (const gate of release.gates.filter((candidate) => candidate.required)) {
    console.log(`  ${gate.status.padEnd(7)} ${gate.id}`);
  }
  const toProduction = { environment: "production", promotedBy: "ci" };
  const promoted = release.status === "ready"
    ? createPromotedAgentReleaseRecord(release, toProduction) // (7)
    : undefined;
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, `${JSON.stringify({ release, promoted }, null, 2)}\n`); // (8)
  if (promoted === undefined) process.exitCode = 1; // (9)
  else console.log(`promoted to ${promoted.environment}: ${promoted.status}`);
  return { release, promoted };
}

if (process.argv[1] === import.meta.filename) {
  await main(process.env.STAGING_HEALTH_URL ?? "", process.env.RELEASE_LABEL ?? "dev");
}

// "Run online evals": record the release you deploy, and serve every production request as a
// durable run pinned to that release, so an online eval can judge the release by what it served.
// Run from the project directory, which holds omega.agent.json.
import { readFileSync } from "node:fs";
import {
  DurableRunController,
  FileAgentReleaseRegistry,
  FileDurableRunStore,
  ProviderRegistry,
  createAgentContract,
  createOmega,
  createProviderFromModel,
  parseAgentSpec,
  type AgentReleaseRecord
} from "@omega/core";

const loadSpec = () => parseAgentSpec(JSON.parse(readFileSync("omega.agent.json", "utf8")));

// Step 1: record the release, in the store the CLI reads.
export async function recordRelease() {
  const agent = loadSpec();
  const providers = new ProviderRegistry().register(createProviderFromModel(agent.model));
  const releases = new FileAgentReleaseRegistry(".omega/releases.json");
  return releases.createRelease({
    agent,
    contract: createAgentContract(agent, { providers }), // (1)
    environment: "staging"
  });
}

// Step 2: serve each request as a durable run that names its release.
export async function serve(release: AgentReleaseRecord, question: string) {
  const agent = loadSpec();
  const app = createOmega({ providers: [createProviderFromModel(agent.model)], agents: [agent] });
  const runs = new DurableRunController({
    runtime: app.runtime,
    store: new FileDurableRunStore(".omega/runs.json")
  });
  return runs.start(agent, { input: question }, {
    metadata: { releaseId: release.id } // (1)
  });
}

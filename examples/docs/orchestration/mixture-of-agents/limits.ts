// Set per-layer concurrency and quorum, and give each participant its own deadline.
import {
  agent,
  createMixtureOfAgents,
  createOmega,
  MIXTURE_OF_AGENTS_MAX_TASK_CHARS,
  MixtureOfAgentsError
} from "@omega/core";
import { functionModel } from "@omega/core/testing";

export async function main() {
  const model = functionModel({
    respond: ({ agent: { id } }) => (id === "critic" ? new Error("Critic is down.") : `${id} ok`)
  });
  const app = createOmega({
    agents: ["analyst", "critic", "editor"].map((id) =>
      agent({ id, name: id, instructions: "Answer.", model: model.id })
    ),
    providers: [model]
  });
  const mixture = createMixtureOfAgents({
    app,
    proposers: ["analyst", "critic"],
    aggregator: "editor",
    layers: 2,
    maxConcurrency: 1, // (1)
    minAnswers: 2, // (2)
    timeoutMs: 5_000 // (3)
  });
  const oversized = await mixture.run("x".repeat(MIXTURE_OF_AGENTS_MAX_TASK_CHARS + 1)).then(
    () => "accepted",
    (error: Error) => error.name
  );
  try {
    await mixture.run("Review the plan.");
  } catch (error) {
    if (!(error instanceof MixtureOfAgentsError)) throw error;
    return {
      oversized,
      stage: error.stage,
      layer: error.layer,
      answered: error.layers.map((answers) => answers.map((answer) => answer.agentId)),
      failed: error.failures.map((failure) => failure.agentId),
      calls: model.requests.map((request) => request.agent.id)
    };
  }
  throw new Error("Expected the layer to fall short of its quorum.");
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));

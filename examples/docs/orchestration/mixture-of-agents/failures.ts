// MixtureOfAgentsResult and MixtureOfAgentsFailure: a proposer that fails is recorded and the layer
// carries on; a layer where every proposer fails, or a failed aggregator, rejects with
// MixtureOfAgentsError. The agents share one scripted model; `down` lists the agents that fail.
import { agent, createMixtureOfAgents, createOmega, MixtureOfAgentsError } from "@omega/core";
import { functionModel } from "@omega/core/testing";

function build(down: string[]) {
  const model = functionModel({
    respond: ({ agent: { id } }) => (down.includes(id) ? new Error(`${id} is down`) : `${id} ok`)
  });
  const app = createOmega({
    agents: ["analyst", "critic", "editor"].map((id) =>
      agent({ id, name: id, instructions: "Answer.", model: model.id })
    ),
    providers: [model]
  });
  return createMixtureOfAgents({ app, proposers: ["analyst", "critic"], aggregator: "editor" });
}

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function main() {
  const partial = await build(["critic"]).run("Review the plan."); // (1)
  const failures = partial.failures.map((f) => ({
    layer: f.layer,
    agentId: f.agentId,
    error: describe(f.error)
  }));

  const outcomes: Record<string, unknown> = {};
  const cases = [["wholeLayer", ["analyst", "critic"]], ["aggregator", ["editor"]]] as const;
  for (const [name, down] of cases) {
    try {
      await build([...down]).run("Review the plan.");
    } catch (error) {
      if (!(error instanceof MixtureOfAgentsError)) throw error;
      outcomes[name] = { // (2)
        stage: error.stage,
        layer: error.layer,
        failed: error.failures.map((f) => f.agentId),
        answered: error.layers.map((answers) => answers.map((a) => a.agentId)),
        cause: error.cause === undefined ? undefined : describe(error.cause)
      };
    }
  }
  return { partial: { output: partial.output, layers: partial.layers, failures }, ...outcomes };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));

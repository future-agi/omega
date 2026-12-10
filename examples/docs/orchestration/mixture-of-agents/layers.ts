// MixtureOfAgentsOptions: app, proposers, aggregator and layers. Two proposers answer in each of two
// layers, then the aggregator synthesizes. The agents share one scripted model that answers by agent id.
import { agent, createMixtureOfAgents, createOmega, type ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";

const lastUser = (request: ModelRequest) =>
  String(request.messages.filter((m) => m.role === "user").at(-1)?.content);

export async function main() {
  const model = functionModel({
    id: "scripted",
    respond: (request) => {
      const seen = lastUser(request);
      const round = seen.includes("previous layer's proposals") ? 2 : 1;
      if (request.agent.id === "editor") return "Use plan B, with plan A's rollback step.";
      const plan = request.agent.id === "analyst" ? "B" : "A";
      return `${request.agent.id} round ${round}: prefer plan ${plan}.`;
    }
  });
  const app = createOmega({
    agents: ["analyst", "critic", "editor"].map((id) =>
      agent({ id, name: id, instructions: `You are the ${id}.`, model: model.id })
    ),
    providers: [model]
  });
  const mixture = createMixtureOfAgents({
    app, // (1)
    proposers: ["analyst", "critic"], // (2)
    aggregator: "editor", // (3)
    layers: 2 // (4)
  });
  const result = await mixture.run("Compare the two migration plans.");
  const synthesis = lastUser(model.requests.at(-1)!);
  return {
    output: result.output,
    layers: result.layers,
    failures: result.failures,
    hasRunId: result.aggregatorRunId.length > 0,
    calls: model.requests.map((request) => request.agent.id),
    editorSaw: JSON.parse(synthesis.slice(synthesis.indexOf("{"))) // (5)
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));

// The five strategies that run on the keyless echo model: each agent answers with its input.
import { createOmega, createSwarmRouter } from "@omega/core";

export async function main() {
  const team = ["researcher", "critic", "editor"].map((id) => {
    return { id, name: id, instructions: `You are the ${id}.`, model: "echo", tools: [] };
  });
  const app = createOmega({ agents: team });
  const agents = ["researcher", "critic"];
  const task = "Summarize Q3.";

  const sequential = await createSwarmRouter({ app, type: "sequential", agents }).run(task); // (1)
  const parallel = await createSwarmRouter({ app, type: "parallel", agents }).run(task); // (2)
  const flow = await createSwarmRouter({
    app,
    type: "flow",
    agents,
    flow: "researcher, critic -> editor" // (3)
  }).run(task);
  const mixture = await createSwarmRouter({
    app,
    type: "mixture",
    agents,
    aggregator: "editor", // (4)
    layers: 2
  }).run(task);
  const voting = await createSwarmRouter({ app, type: "majority-voting", agents }).run(task); // (5)

  return {
    sequential: sequential.strategy === "sequential" ? sequential.result.output : null,
    parallel: parallel.strategy === "parallel" ? parallel.result.output : null,
    flow: flow.strategy === "flow" ? flow.result.status : null,
    mixture: mixture.strategy === "mixture" ? mixture.result.layers.length : null,
    voting: voting.strategy === "majority-voting" ? voting.result.winner : null,
    failures: [sequential, parallel, flow, mixture, voting].map((run) => run.failures.length)
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));

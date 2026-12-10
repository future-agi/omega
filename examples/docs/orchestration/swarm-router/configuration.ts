// Every strategy in type and fallback is built when the router is created, so a bad option throws
// there, before any agent runs. Options of a strategy that is not listed are not read.
import { createOmega, createSwarmRouter, type SwarmRouterOptions } from "@omega/core";

export async function main() {
  const team = ["researcher", "critic", "editor"].map((id) => {
    return { id, name: id, instructions: `You are the ${id}.`, model: "echo", tools: [] };
  });
  const app = createOmega({ agents: team });
  const agents = ["researcher", "critic"];
  const attempt = (options: Omit<SwarmRouterOptions, "app">) => {
    try {
      createSwarmRouter({ app, ...options });
      return "created";
    } catch (error) {
      return `${(error as Error).name}: ${(error as Error).message}`;
    }
  };
  return {
    noAggregator: attempt({ type: "sequential", agents, fallback: ["mixture"] }), // (1)
    repeatedType: attempt({ type: "sequential", agents, fallback: ["sequential"] }),
    unknownAgent: attempt({ type: "sequential", agents: ["writer"] }),
    tooManyLayers: attempt({ type: "mixture", agents, aggregator: "editor", layers: 6 }),
    tooManyLoops: attempt({ type: "hierarchical", agents, director: "editor", maxLoops: 11 }),
    directorAsWorker: attempt({ type: "hierarchical", agents: ["editor"], director: "editor" }),
    tooManyMessages: attempt({ type: "group-chat", agents, maxMessages: 201 }),
    badFlow: attempt({ type: "flow", agents, flow: "researcher -> writer" }),
    unusedOption: attempt({ type: "sequential", agents, layers: 99 }) // (2)
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));

// Group chat and the hierarchical swarm need agents that reply in JSON. The echo model does not, so
// both end in a typed failure and the router falls back to the sequential chain.
import { createOmega, createSwarmRouter, SwarmRouterError } from "@omega/core";

export async function main() {
  const team = ["researcher", "critic", "editor"].map((id) => {
    return { id, name: id, instructions: `You are the ${id}.`, model: "echo", tools: [] };
  });
  const app = createOmega({ agents: team });
  const router = createSwarmRouter({
    app,
    type: "group-chat", // (1)
    agents: ["researcher", "critic"],
    maxMessages: 4,
    director: "editor",
    fallback: ["hierarchical", "sequential"] // (2)
  });
  const run = await router.run("Summarize Q3.");
  const failures = run.failures.map((failure) => {
    const error = failure.error as Error & { code?: string };
    return `${failure.strategy}: ${error.name}${error.code ? ` ${error.code}` : ""}`;
  });

  let allFailed = "";
  try {
    await createSwarmRouter({ app, type: "group-chat", agents: ["researcher"] }).run("Summarize Q3.");
  } catch (error) {
    if (error instanceof SwarmRouterError) allFailed = `${error.code}: ${error.message}`; // (3)
  }
  return {
    strategy: run.strategy,
    output: run.strategy === "sequential" ? run.result.output : null,
    failures,
    allFailed
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));

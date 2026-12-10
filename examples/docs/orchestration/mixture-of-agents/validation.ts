// MixtureOfAgentsOptions validation: createMixtureOfAgents checks every option before any agent runs,
// and run() refuses a blank task and one execution's journal state. Every message is the thrown text.
import { agent, createMixtureOfAgents, createOmega } from "@omega/core";
import type { MixtureOfAgentsOptions } from "@omega/core";

export async function main() {
  const app = createOmega({ agents: [agent({ id: "a", name: "A", instructions: "Answer." })] });
  const attempt = (options: Partial<MixtureOfAgentsOptions>) => {
    try {
      createMixtureOfAgents({ app, proposers: ["a"], aggregator: "a", ...options });
      return "ok";
    } catch (error) {
      return `${(error as Error).name}: ${(error as Error).message}`;
    }
  };
  const created = {
    noProposers: attempt({ proposers: [] }), // (1)
    duplicate: attempt({ proposers: ["a", "a"] }),
    blankAggregator: attempt({ aggregator: " " }),
    sixLayers: attempt({ layers: 6 }), // (2)
    fractional: attempt({ layers: 1.5 })
  };
  const mixture = createMixtureOfAgents({ app, proposers: ["a"], aggregator: "a" });
  const refused = (promise: Promise<unknown>) =>
    promise.then(() => "ok", (error: Error) => `${error.name}: ${error.message}`);
  const run = {
    blankTask: await refused(mixture.run("  ")),
    journal: await refused(mixture.run("Go.", { journal: {} as never })) // (3)
  };
  return { created, run };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));

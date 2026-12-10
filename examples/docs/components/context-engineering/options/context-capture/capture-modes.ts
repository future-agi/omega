// The runtime options contextCapture and contextVersions: what each run records about the memory
// context it was given, and where.
import {
  agent,
  createOmega,
  createProviderFromModel,
  InMemoryContextVersionRegistry,
  InMemoryMemoryStore
} from "@omega/core";

async function runWith(contextCapture: "summary" | "rendered" | "off") {
  const memory = new InMemoryMemoryStore();
  await memory.put({ scope: "global", content: "Seat 14A is free.", tags: [], importance: 0.5 });
  const contextVersions = new InMemoryContextVersionRegistry(); // (1)
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    memory,
    contextVersions,
    contextCapture, // (2)
    agents: [
      agent({
        name: "Seats",
        instructions: "Pick a free seat.",
        model: "openai:gpt-4o-mini",
        memory: { enabled: true, scopes: ["global"], topK: 3 }
      })
    ]
  });
  await app.run("Which seat is free?");
  return contextVersions.list();
}

export async function main() {
  return {
    summary: await runWith("summary"), // (3)
    rendered: await runWith("rendered"),
    off: await runWith("off")
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());

// DefineAgentOptions: `modalities`. The list is copied to the spec and checked against what the
// model provider supports when the run starts. A kind the provider does not support is a contract
// warning, not a refusal: the run goes ahead.
import { agent, createOmega, InMemoryTraceSink } from "@omega/core";

export async function main() {
  const trace = new InMemoryTraceSink();
  const app = createOmega({
    trace,
    agents: [
      agent({
        name: "Screenshot reader",
        instructions: "Describe the screenshot.",
        model: "echo", // (1)
        modalities: ["text", "image"] // (2)
      })
    ]
  });
  const result = await app.run("What does the screenshot show?");
  const contract = trace.events.find((event) => event.kind === "agent.contract.evaluated");
  return { result, contract };
}

if (process.argv[1] === import.meta.filename) await main();

// OmegaAppOptions: `providers`, `tools`, `agents` and `defaultAgent`, and the run option `agentId`.
// The app keeps one registry of each; `app.run` runs the default agent or the one you name.
import { agent, createOmega, createProviderFromModel, ProviderRegistry } from "@omega/core";

export async function main() {
  const model = "openai:gpt-4o-mini";
  const app = createOmega({
    providers: [createProviderFromModel(model)], // (1)
    agents: [
      agent({ id: "support", name: "Support", instructions: "Answer order questions.", model }),
      agent({ id: "offline", name: "Offline", instructions: "Repeat the question." }) // (2)
    ],
    defaultAgent: "offline" // (3)
  });

  const byDefault = await app.run("Where is order A-1042?");
  const byName = await app.run("support", "Where is order A-1042?"); // (4)
  const byOption = await app.run("Where is order A-1042?", { agentId: "support" });
  const unknown = await app.run("nobody", "Hello?").catch((error: Error) => error.message);

  const bare = createOmega({
    providers: new ProviderRegistry(), // (5)
    agents: [agent({ name: "Offline", instructions: "Repeat the question." })]
  });
  const noEcho = await bare.run("Hello?").catch((error: Error) => error.message);

  return { byDefault, byName, byOption, unknown, noEcho, hasEcho: app.providers.has("echo") };
}

if (process.argv[1] === import.meta.filename) await main();

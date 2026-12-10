// OmegaSessionOptions.agentId: which agent the session's runs use.
import { agent, createOmega, createProviderFromModel } from "@omega/core";

export async function main() {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({ id: "triage", name: "Triage", instructions: "Route.", model: "openai:gpt-4o-mini" }),
      agent({ id: "billing", name: "Billing", instructions: "Bill.", model: "openai:gpt-4o-mini" })
    ]
  });

  const open = app.session(); // (1)
  const byDefault = await open.run("Hello.");
  const byOption = await open.run("Hello.", { agentId: "billing" });

  const pinned = app.session({ agentId: "billing" }); // (2)
  const pinnedRun = await pinned.run("Hello.", { agentId: "triage" });
  const byName = await pinned.run("triage", "Hello."); // (3)

  let unknown = "";
  try {
    await pinned.run("refunds", "Hello.");
  } catch (error) {
    unknown = (error as Error).message; // (4)
  }
  const agents = [byDefault, byOption, pinnedRun, byName].map((run) => run.agentId);
  return { agents, unknown };
}

if (process.argv[1] === import.meta.filename) await main();

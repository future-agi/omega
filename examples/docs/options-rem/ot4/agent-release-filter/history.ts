// AgentReleaseFilter: read a release store's history by agent, environment, status and count.
// One release goes from development to staging to production and is rolled back; a second agent
// has a release still waiting for review.
import {
  InMemoryAgentReleaseRegistry,
  ProviderRegistry,
  ToolRegistry,
  agent,
  createAgentContract,
  createAgentReleaseRecord,
  createPromotedAgentReleaseRecord,
  createRolledBackAgentReleaseRecord,
  echoModel,
  tool
} from "@omega/core";

const lookupTicket = tool({
  name: "lookup_ticket",
  description: "Read a support ticket by id.",
  inputSchema: { id: "string" },
  annotations: { readOnly: true },
  execute: ({ id }: { id: string }) => ({ id, text: "Login fails with a 500." })
});
const summarizer = agent({
  name: "Summarizer",
  instructions: "Summarize the ticket.",
  model: "echo",
  tools: [lookupTicket],
  sandbox: { mode: "local", root: ".omega/workspace", network: "none" }
});
const triage = agent({ name: "Triage", instructions: "Route the ticket.", model: "echo" });

export async function main() {
  const registry = new InMemoryAgentReleaseRegistry();
  const contract = createAgentContract(summarizer.spec, {
    providers: new ProviderRegistry().register(echoModel()),
    tools: new ToolRegistry().register(lookupTicket)
  });
  const created = createAgentReleaseRecord(
    { agent: summarizer.spec, contract, label: "2.1.0" },
    { createdAt: "2026-01-05T09:00:00.000Z" }
  );
  const staged = createPromotedAgentReleaseRecord(created, {
    environment: "staging",
    promotedAt: "2026-01-06T09:00:00.000Z"
  });
  const live = createPromotedAgentReleaseRecord(staged, {
    environment: "production",
    promotedAt: "2026-01-07T09:00:00.000Z"
  });
  const rolledBack = createRolledBackAgentReleaseRecord(live, { reason: "error rate over SLO" });
  for (const record of [created, staged, live, rolledBack]) await registry.saveRelease(record);
  await registry.createRelease({ agent: triage.spec }); // (1)

  const list = async (filter: Parameters<typeof registry.listReleases>[0]) =>
    (await registry.listReleases(filter)).map((r) => `${r.agentId} ${r.environment} ${r.status}`);
  return {
    summarizer: await list({ agentId: "summarizer" }), // (2)
    production: await list({ environment: "production" }),
    promoted: await list({ agentId: "summarizer", status: "promoted" }),
    waiting: await list({ status: "review_required" }),
    lastLive: await list({ agentId: "summarizer", environment: "production", limit: 1 }), // (3)
    lastOverall: await list({ limit: 1 }) // (4)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());

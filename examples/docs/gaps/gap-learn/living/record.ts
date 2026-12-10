// Record graded runs: an append-only experience store per tenant. Only runs with an executed score
// count, another tenant reads nothing, and the store saves to a string and loads back.
import { AgentExperienceStore } from "@omega/core";

const AT = "2026-09-27T09:00:00.000Z";

export async function main() {
  const store = new AgentExperienceStore();
  const desk = { agentId: "order-desk", tenantScope: "acme", version: "v0", at: AT };
  store.append({
    ...desk, input: "Where is A-2?", traceRef: "trace-0192", // (1)
    outcome: "failure", executedScore: 0, // (2)
    metadata: { weakness: { errorClasses: { unverified_status: 1 } } } // (3)
  });
  store.append({ ...desk, input: "Where is A-5?", outcome: "success", executedScore: 1 });
  store.append({ ...desk, input: "Thanks!", outcome: "unknown" }); // (4)

  const { graded, passed } = store.successRate("acme", "order-desk");
  console.log(`acme: ${store.read("acme").length} runs, ${passed}/${graded} graded runs passed`);
  console.log(`globex reads: ${store.read("globex").length} runs`); // (5)
  const restored = AgentExperienceStore.load(store.serialize()); // (6)
  console.log(`restored: ${restored.size} runs, first trace ${restored.read("acme")[0]?.traceRef}`);
  return { store, restored };
}

if (process.argv[1] === import.meta.filename) await main();

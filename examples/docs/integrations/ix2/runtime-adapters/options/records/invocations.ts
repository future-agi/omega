// Invocation records: each call you make through the bridge, kept in a registry with where it came
// from. Saving the same invocation again returns the stored record.
import {
  InMemoryOmegaRuntimeAdapterRegistry,
  createOmegaRuntimeAdapterInvocation
} from "@omega/core";

export async function main() {
  const registry = new InMemoryOmegaRuntimeAdapterRegistry();
  const invocation = createOmegaRuntimeAdapterInvocation({ // (1)
    adapterId: "incident-summarizer",
    operation: "agent_run",
    objective: "Summarize INC-7",
    status: "succeeded",
    startedAt: "2026-09-25T09:00:00.000Z"
  });

  const saved = await registry.saveInvocation({
    invocation,
    source: "nightly-report", // (2)
    tags: ["inc-7"],
    createdAt: "2026-09-25T09:00:05.000Z", // (3)
    metadata: { requestedBy: "pager", webhookToken: "whk-51a" } // (4)
  });
  console.log(`tags: ${saved.tags.join(", ")}`);
  console.log(`metadata: ${JSON.stringify(saved.metadata)}`);

  const again = await registry.saveInvocation({ invocation, source: "retry-loop" }); // (5)
  const count = (await registry.listInvocations()).length;
  console.log(`saved again: source ${again.source}, ${count} record`);

  await registry.saveInvocation({ invocation, id: "inc-7-summary" }); // (6)
  const tagged = await registry.listInvocations({ tag: "inc-7" });
  const all = await registry.listInvocations({ adapterId: "incident-summarizer" });
  console.log(`with an id of your own: ${all.length} records, ${tagged.length} tagged inc-7`);
  return registry;
}

if (process.argv[1] === import.meta.filename) await main();

// The gate an agent's own reads and writes go through: a grant on the team path reaches the
// agent's node below it, the writer is recorded as the checked principal, and a revoke closes the
// next read.
import {
  ManagedMemoryError,
  createManagedMemoryGate,
  createMemoryEventLog,
  createMemoryScopeRef
} from "@omega/memory";

export async function main() {
  const eventLog = createMemoryEventLog();
  const gate = createManagedMemoryGate({ eventLog }); // (1)
  const bot = createMemoryScopeRef({ id: "org:acme/team:ops/agent:bot", scope: "agent" });

  gate.grant("org:acme/team:ops", "bot", ["read", "write"], { inherited: true }); // (2)
  const event = gate.write({
    principalId: "bot",
    scope: bot,
    content: { text: "Restart the queue worker with the drain flag." },
    producer: { id: "someone-else", name: "Ops bot", source: "tool" } // (3)
  });
  const pack = await gate.recall({ principalId: "bot", scope: bot, q: "restart the queue worker" });
  console.log(`written by ${event.producer.id} (${event.producer.source})`);
  console.log(`recalled: ${pack.items.map((item) => item.content).join(" | ")}`);

  gate.revoke("org:acme/team:ops", "bot"); // (4)
  try {
    await gate.recall({ principalId: "bot", scope: bot });
  } catch (error) {
    if (!(error instanceof ManagedMemoryError)) throw error;
    console.log(`after revoke: ${error.code} ${error.message}`);
  }
  return { event, pack, authority: gate.policyAuthority };
}

if (process.argv[1] === import.meta.filename) await main();

// graph and embedder: how a recall that carries a query ranks. Association (on by default) lifts
// records linked to the query through a shared entity; an embedder re-ranks by similarity to the
// query; with neither, the query does not change the order.
import {
  createManagedMemoryGate,
  createMemoryEventLog,
  createMemoryScopeRef,
  type ManagedMemoryGateOptions,
  type MemoryEmbedder
} from "@omega/memory";

const NOTES = [
  "Marisol owns the quarterly ledger reconciliation.",
  "Refund invoices go to finance.",
  "Restart the queue worker with the drain flag.",
  "The quarterly ledger reconciliation moved to the second week of March."
];

async function recall(options: Partial<ManagedMemoryGateOptions>, q: string) {
  const gate = createManagedMemoryGate({ eventLog: createMemoryEventLog(), ...options });
  const scope = createMemoryScopeRef({ id: "org:acme/agent:bot", scope: "agent" });
  gate.grant(scope, "bot", ["read", "write"]);
  for (const text of NOTES) gate.write({ principalId: "bot", scope, content: { text } });
  const pack = await gate.recall({ principalId: "bot", scope, q, now: "2026-09-01T09:00:00.000Z" });
  return pack.items.map((item) => item.content);
}

export async function main() {
  const words = ["queue", "worker", "restart", "refund", "invoice", "ledger"];
  const embedder: MemoryEmbedder = {
    id: "keyword-8", // (1)
    embed: (text) => words.map((word) => (text.toLowerCase().includes(word) ? 1 : 0))
  };
  const question = "When is the reconciliation Marisol owns?";
  return {
    association: await recall({}, question), // (2)
    noAssociation: await recall({ graph: false }, question),
    noLegs: await recall({ graph: false }, "restart the queue worker"), // (3)
    embedderOnly: await recall({ graph: false, embedder }, "restart the queue worker")
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());

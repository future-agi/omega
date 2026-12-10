// kind, tags, groundTruthReceiptRef, producer and source: what a gate write stores. kind defaults to
// observe and decides which right the write needs; the producer id is always the checked principal;
// a receipt reference makes the entry executed evidence, which a recall ranks above an observation.
import {
  ManagedMemoryError,
  createManagedMemoryGate,
  createMemoryEventLog,
  createMemoryScopeRef
} from "@omega/memory";

export async function main() {
  const gate = createManagedMemoryGate({ eventLog: createMemoryEventLog() });
  const scope = createMemoryScopeRef({ id: "org:acme/team:ops/agent:bot", scope: "agent" });
  gate.grant(scope, "bot", ["read", "write"]);

  const plain = gate.write({
    principalId: "bot",
    scope,
    content: { text: "The nightly export ran twice." } // (1)
  });
  const backed = gate.write({
    principalId: "bot",
    scope,
    kind: "observe",
    content: { text: "The nightly export finished in 4 minutes." },
    tags: ["export"], // (2)
    groundTruthReceiptRef: "receipt:run-8841", // (3)
    producer: { id: "someone-else", name: "Export watcher", source: "tool" } // (4)
  });
  const told = gate.write({
    principalId: "bot",
    scope,
    kind: "lesson",
    content: { text: "Check the export lock before a rerun." },
    source: "user" // (5)
  });

  let consolidate = "allowed";
  try {
    const summary = { text: "Exports this week: 2." };
    gate.write({ principalId: "bot", scope, kind: "consolidate", content: summary }); // (6)
  } catch (error) {
    if (!(error instanceof ManagedMemoryError)) throw error;
    consolidate = error.code;
  }

  const pack = await gate.recall({ principalId: "bot", scope });
  return {
    written: [plain, backed, told].map((event) => ({
      kind: event.kind,
      producer: `${event.producer.id}/${event.producer.source}`,
      tags: event.tags ?? [],
      receipt: event.groundTruthReceiptRef ?? null
    })),
    consolidate,
    recalled: pack.items.map((item) => ({
      content: item.content,
      refs: item.citation.sourceRefs.filter((ref) => !ref.startsWith("scope:")),
      receipt: item.citation.receiptRef ?? null
    }))
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));

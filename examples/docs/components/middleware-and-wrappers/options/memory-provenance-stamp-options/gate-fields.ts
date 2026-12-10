// MemoryProvenanceStampOptions: `sessionId`, `reviewId` and `gateStatus` are recorded only when set.
// A wrapper with no options stamps `source: "unknown"` and nothing else.
import {
  InMemoryMemoryStore,
  createProvenanceStampingMemoryStore,
  readMemoryProvenance
} from "@omega/memory";

const record = { scope: "user" as const, ownerId: "u1", tags: [], importance: 0.5 };

export async function main() {
  const gated = createProvenanceStampingMemoryStore(new InMemoryMemoryStore(), {
    source: "tool",
    sessionId: "chat-7", // (1)
    reviewId: "review-1", // (2)
    gateStatus: "admitted"
  });
  const bare = createProvenanceStampingMemoryStore(new InMemoryMemoryStore()); // (3)

  const stamps = {
    gated: readMemoryProvenance(await gated.put({ ...record, content: "prefers aisle seats" })),
    bare: readMemoryProvenance(await bare.put({ ...record, content: "prefers window seats" }))
  };
  for (const [label, stamp] of Object.entries(stamps)) {
    const { protocol: _protocol, writtenAt: _writtenAt, ...fields } = stamp!;
    console.log(`${label.padEnd(6)} ${JSON.stringify(fields)}`);
  }
  return stamps;
}

if (process.argv[1] === import.meta.filename) await main();

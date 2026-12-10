// A store wrapper sits between the runtime and its memory store. This one stamps who wrote each
// record and forwards every other method unchanged.
import { runAgent } from "@omega/core";
import {
  InMemoryMemoryStore,
  createProvenanceStampingMemoryStore,
  readMemoryProvenance
} from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const memory = createProvenanceStampingMemoryStore(store, { // (1)
    source: "runtime",
    writerAgentId: "support"
  });
  await runAgent(
    {
      name: "Support",
      instructions: "Answer briefly.",
      model: "openai:gpt-4o-mini",
      memory: "session"
    },
    "My order number is A-1042.",
    { memory, run: { sessionId: "chat-7" } } // (2)
  );
  const records = await store.list(); // (3)
  for (const record of records) {
    const stamp = readMemoryProvenance(record);
    const who = `source=${stamp?.source} writer=${stamp?.writerAgentId}`;
    console.log(`${record.content.padEnd(28)} ${who}`);
  }
  return records;
}

if (process.argv[1] === import.meta.filename) await main();

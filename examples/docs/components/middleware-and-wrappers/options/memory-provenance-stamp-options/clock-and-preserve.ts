// MemoryProvenanceStampOptions: `now` fixes the timestamp a stamp records, and `preserveExisting`
// decides whether a second wrapper keeps the first stamp or replaces it.
import {
  InMemoryMemoryStore,
  createProvenanceStampingMemoryStore,
  readMemoryProvenance
} from "@omega/memory";

export async function main() {
  const imported = createProvenanceStampingMemoryStore(new InMemoryMemoryStore(), {
    source: "import",
    writerAgentId: "migrator",
    note: "from the old CRM",
    now: () => "2026-01-01T00:00:00.000Z" // (1)
  });
  const original = await imported.put({
    scope: "user",
    ownerId: "u1",
    content: "prefers email",
    tags: [],
    importance: 0.5
  });

  const copy = { ...original, metadata: original.metadata ?? {} }; // (2)
  const keeps = createProvenanceStampingMemoryStore(new InMemoryMemoryStore(), {
    source: "runtime",
    preserveExisting: true // (3)
  });
  const replaces = createProvenanceStampingMemoryStore(new InMemoryMemoryStore(), {
    source: "runtime" // (4)
  });
  const kept = await keeps.put(copy);
  const replaced = await replaces.put(copy);

  const lines = [original, kept, replaced].map((record, index) => {
    const stamp = readMemoryProvenance(record);
    const label = ["first write", "preserveExisting", "default"][index]!;
    return `${label.padEnd(17)} source=${stamp?.source} writer=${stamp?.writerAgentId ?? "-"}`;
  });
  lines.push(`writtenAt: ${readMemoryProvenance(original)?.writtenAt}`);
  for (const line of lines) console.log(line);
  return { original, kept, replaced };
}

if (process.argv[1] === import.meta.filename) await main();

// MemoryDocument: `title`, `tags`, `kind` and `importance` are stamped on every chunk the document
// becomes. Omit them and each chunk is a `semantic` record at importance 0.6 with no authored tags.
import { InMemoryMemoryStore, ingestMemoryDocument } from "@omega/memory";

const binding = { scope: "org", orgId: "acme" } as const;
const provenance = { sourceUri: "upload://policies/42", channel: "upload", actor: "hr-team" };

export async function main() {
  const store = new InMemoryMemoryStore();
  await ingestMemoryDocument(
    {
      id: "travel",
      title: "Travel policy", // (1)
      text: "Book trains for trips under four hours.",
      tags: ["finance"], // (2)
      kind: "procedural", // (3)
      importance: 0.9,
      binding,
      provenance
    },
    { store }
  );
  await ingestMemoryDocument(
    { id: "canteen", text: "Lunch is at noon.", importance: 7, binding, provenance }, // (4)
    { store }
  );

  const records = await store.list("org");
  return records.map((record) => {
    const ingest = record.metadata?.ingest as { documentId: string; headingPath: string[] };
    return {
      document: ingest.documentId,
      headingPath: ingest.headingPath,
      tags: record.tags,
      kind: record.kind,
      importance: record.importance
    };
  });
}

if (process.argv[1] === import.meta.filename) console.log(await main());

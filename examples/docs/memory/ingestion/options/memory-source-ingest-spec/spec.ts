// MemorySourceIngestSpec: everything about an ingest that the source itself cannot say. Each field
// ends up on every record the source becomes; `title` as metadata.ingest.title and a lower-case tag.
import { InMemoryMemoryStore, ingestMemorySource } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const receipt = await ingestMemorySource(
    { uri: "https://intranet.test/holidays.md", text: "Offices close on 24 December." },
    {
      id: "holidays-2026", // (1)
      binding: { scope: "org", orgId: "acme" }, // (2)
      actor: "hr-sync",
      title: "Holiday calendar", // (3)
      tags: ["hr", "calendar"],
      kind: "procedural",
      importance: 1.4, // (4)
      sourceUpdatedAt: "2026-09-01T00:00:00.000Z",
      extra: { team: "people-ops" } // (5)
    },
    { store }
  );
  const [record] = await store.list("org");
  const ingest = record?.metadata?.ingest as Record<string, unknown>;
  return {
    receipt: receipt.documentId,
    record: { kind: record?.kind, importance: record?.importance, tags: record?.tags },
    ingest: {
      channel: ingest.channel,
      actor: ingest.actor,
      sourceUpdatedAt: ingest.sourceUpdatedAt,
      team: (ingest.extra as Record<string, unknown>).team
    },
    title: ingest.title
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());

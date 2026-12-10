// MemoryDocumentProvenance: where the text came from and who ingested it, stored on every record
// under `metadata.ingest`. An ingest with no actor is refused.
import { InMemoryMemoryStore, ingestMemoryDocument } from "@omega/memory";

const binding = { scope: "workspace", workspaceId: "finance" } as const;

export async function main() {
  const store = new InMemoryMemoryStore();
  await ingestMemoryDocument(
    {
      id: "q3-close",
      text: "Close the Q3 books by October 7.",
      binding,
      provenance: {
        sourceUri: "gdrive://files/1Qx9", // (1)
        channel: "connector:gdrive",
        actor: "drive-sync",
        sourceUpdatedAt: "2026-09-20T08:00:00.000Z", // (2)
        extra: { folder: "Finance/Close" } // (3)
      }
    },
    { store }
  );

  let unattributed = "";
  try {
    await ingestMemoryDocument(
      {
        id: "q3-close",
        text: "Close the Q3 books by October 9.",
        binding,
        provenance: {
          sourceUri: "gdrive://files/1Qx9",
          channel: "connector:gdrive",
          actor: " " // (4)
        }
      },
      { store }
    );
  } catch (error) {
    unattributed = (error as { code: string }).code;
  }

  const [record] = await store.list("workspace");
  const ingest = record?.metadata?.ingest as Record<string, unknown>;
  return {
    stored: {
      sourceUri: ingest.sourceUri,
      channel: ingest.channel,
      actor: ingest.actor,
      sourceUpdatedAt: ingest.sourceUpdatedAt,
      extra: ingest.extra
    },
    content: record?.content,
    unattributed
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());

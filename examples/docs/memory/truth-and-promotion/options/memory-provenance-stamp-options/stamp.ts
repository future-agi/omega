// MemoryProvenanceStampOptions: who wrote a record, in which session and through which path.
import {
  readMemoryProvenance,
  stampMemoryProvenance,
  summarizeMemoryProvenance
} from "@omega/memory";

export async function main() {
  const draft = {
    scope: "workspace" as const, workspaceId: "acme", content: "Refunds need a receipt.",
    tags: [], importance: 0.9, metadata: { topic: "refunds" }
  };
  const bare = stampMemoryProvenance(draft, { now: () => "2026-09-25T09:00:00.000Z" }); // (1)
  const full = stampMemoryProvenance(draft, {
    source: "learning", // (2)
    writerAgentId: "support-agent",
    sessionId: "s-42",
    reviewId: "review-7", // (3)
    gateStatus: "admitted",
    note: "distilled from ticket 4417",
    now: () => "2026-09-25T09:05:00.000Z"
  });
  const restamped = stampMemoryProvenance(full, {
    source: "import", now: () => "2026-09-26T00:00:00Z"
  });
  const kept = stampMemoryProvenance(full, { source: "import", preserveExisting: true }); // (4)

  const rows = { bare, full, restamped, kept };
  for (const [label, record] of Object.entries(rows)) {
    console.log(`${label}: ${summarizeMemoryProvenance(record)}`);
  }
  const forged = { metadata: { provenance: { source: "user", writtenAt: "2026-09-25" } } };
  const read = readMemoryProvenance(forged); // (5)
  console.log(`header without the protocol: ${JSON.stringify(read)}`);
  const untouched = !("provenance" in draft.metadata);
  console.log(`other metadata kept: ${full.metadata.topic}; input unchanged: ${untouched}`);
  return rows;
}

if (process.argv[1] === import.meta.filename) await main();

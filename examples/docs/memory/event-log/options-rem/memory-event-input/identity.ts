// MemoryEventInput: the optional fields that identify and label an event. `id` and `recordedAt`
// are filled in when omitted; `tags`, `metadata` and `groundTruthReceiptRef` are stored as labels.
import { createMemoryEventLog, createMemoryScopeRef, MemoryEventLogError } from "@omega/memory";

const scope = createMemoryScopeRef({ id: "team:acme", scope: "workspace", workspaceId: "acme" });
const producer = { id: "importer", source: "import" } as const;

export async function main() {
  const log = createMemoryEventLog({ now: () => "2026-09-25T09:00:00.000Z" });
  const imported = log.append({
    id: "crm-4471", // (1)
    kind: "observe",
    scope,
    producer,
    recordedAt: "2026-03-02T10:15:00.000Z", // (2)
    content: { text: "Acme renewed for two years." },
    tags: [" renewal ", "renewal", "crm"], // (3)
    metadata: { crmRecord: 4471 },
    groundTruthReceiptRef: "gtr_signed-contract-4471" // (4)
  });
  const fresh = log.append({ kind: "observe", scope, producer, content: { text: "Call booked." } });

  let again = "";
  try {
    log.append({ id: "crm-4471", kind: "observe", scope, producer, content: { text: "x" } }); // (5)
  } catch (error) {
    again = (error as MemoryEventLogError).code;
  }
  return {
    imported: {
      id: imported.id,
      recordedAt: imported.recordedAt,
      tags: imported.tags,
      metadata: imported.metadata,
      receipt: imported.groundTruthReceiptRef,
      protocol: imported.protocol
    },
    fresh: { minted: fresh.id.startsWith("mev_"), recordedAt: fresh.recordedAt },
    again
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());

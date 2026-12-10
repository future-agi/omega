// MemoryQuarantineInput: keep a machine-written record out of recall until a person reviews it.
import {
  InMemoryMemoryStore,
  MEMORY_QUARANTINE_METADATA_KEY,
  clampQuarantinedImportance,
  isQuarantinedMemoryRecord,
  memoryQuarantineVerdict
} from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const verdict = memoryQuarantineVerdict({ reason: "needs_review", status: "distilled" }); // (1)
  const record = await store.put({
    scope: "workspace",
    workspaceId: "acme",
    content: "Refunds above 500 USD need a second approver.",
    tags: ["distilled"],
    importance: clampQuarantinedImportance(0.9), // (2)
    metadata: { [MEMORY_QUARANTINE_METADATA_KEY]: verdict } // (3)
  });

  const query = { text: "refund approver", scopes: ["workspace" as const], workspaceId: "acme" };
  const recalled = await store.search(query); // (4)
  const inspected = await store.search({ ...query, includeQuarantined: true }); // (5)

  const quarantined = isQuarantinedMemoryRecord(record);
  console.log(`quarantined: ${quarantined}, importance: ${record.importance}`);
  console.log(`default recall: ${recalled.length} result(s)`);
  console.log(`with includeQuarantined: ${inspected.length} result(s)`);
  console.log(`release: ${verdict.release}`);
  return { record, recalled, inspected, verdict };
}

if (process.argv[1] === import.meta.filename) await main();

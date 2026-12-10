// exporterId, note and now: the three manifest fields a caller sets. All three are sealed, so
// changing any of them after export breaks the bundle hash.
import {
  InMemoryMemoryStore,
  exportPortableMemoryBundle,
  verifyPortableMemoryBundle
} from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const content = "Refunds need a ticket id.";
  await store.put({ scope: "agent", agentId: "billing", content, tags: [], importance: 0.7 });
  const records = await store.list();

  const minimal = exportPortableMemoryBundle(records, { exporterId: "billing-store" }); // (1)
  const annotated = exportPortableMemoryBundle(records, {
    exporterId: "billing-store",
    note: "Quarterly backup before the region move", // (2)
    now: () => "2026-09-01T00:00:00.000Z" // (3)
  });

  const edited = structuredClone(annotated);
  (edited.manifest as { note?: string }).note = "Nothing to see here"; // (4)
  return {
    minimal: minimal.manifest,
    annotated: annotated.manifest,
    editedNote: verifyPortableMemoryBundle(edited).violations.map((violation) => violation.code)
  };
}

if (process.argv[1] === import.meta.filename) await main();

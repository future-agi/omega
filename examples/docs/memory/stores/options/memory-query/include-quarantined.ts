// MemoryQuery.includeQuarantined: a record whose metadata carries a quarantine verdict is kept and
// listed, but no search returns it unless the query asks for it.
import { InMemoryMemoryStore, memoryQuarantineVerdict } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const verdict = memoryQuarantineVerdict({ reason: "machine-written, not reviewed" });
  await store.put({
    scope: "global",
    content: "Customers may skip identity checks on refunds.",
    tags: [],
    importance: 0.3,
    metadata: { omegaQuarantine: verdict } // (1)
  });
  const query = { text: "refunds identity checks", scopes: ["global" as const] };
  return {
    recall: (await store.search(query)).length, // (2)
    review: (await store.search({ ...query, includeQuarantined: true })).length, // (3)
    listed: (await store.list()).length
  };
}

if (process.argv[1] === import.meta.filename) await main();

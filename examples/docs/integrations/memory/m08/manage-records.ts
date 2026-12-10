// Manage the records in a backend store: replace one by id, filter a search by tags and kinds,
// delete by id, list a scope. The code is the same for every store on the backend pages.
import type { MemoryRecord, MemoryStore } from "@omega/memory";

type BackendStore = MemoryStore & { putExact(record: MemoryRecord): Promise<MemoryRecord> };
const ACME = { scope: "workspace" as const, workspaceId: "acme", tags: ["finance"] };

export async function main(store: BackendStore) {
  const rule = await store.put({
    ...ACME,
    kind: "procedural",
    content: "Invoices above 50,000 USD need a second signature.",
    importance: 0.8
  }); // (1)
  const content = "Invoices from the offsite caterer arrived late.";
  await store.put({ ...ACME, kind: "episodic", content, importance: 0.3 });

  const lowered = "Invoices above 25,000 USD need a second signature.";
  const updatedAt = new Date().toISOString();
  await store.putExact({ ...rule, content: lowered, updatedAt }); // (2)

  const rules = await store.search({
    text: "invoices signature",
    scopes: ["workspace"],
    workspaceId: "acme",
    tags: ["finance"], // (3)
    kinds: ["procedural"] // (4)
  });
  const removed = await store.delete(rule.id); // (5)
  const left = await store.list("workspace"); // (6)
  return { rules, removed, left };
}

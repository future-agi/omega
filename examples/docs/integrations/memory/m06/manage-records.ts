// Manage the records in a backend store: replace one by id, filter a search by tags and kinds,
// delete by id, list a scope. The code is the same for every store on the backend pages.
import type { MemoryRecord, MemoryStore } from "@omega/memory";

type BackendStore = MemoryStore & { putExact(record: MemoryRecord): Promise<MemoryRecord> };
const ACME = { scope: "workspace" as const, workspaceId: "acme", tags: ["support"] };

export async function main(store: BackendStore) {
  const rule = await store.put({
    ...ACME,
    kind: "procedural",
    content: "Refunds above 500 EUR need a manager's approval.",
    importance: 0.8
  }); // (1)
  const note = "Refunds for the March outage were approved late.";
  await store.put({ ...ACME, kind: "episodic", content: note, importance: 0.3 });

  const raised = "Refunds above 1,000 EUR need a manager's approval.";
  const updatedAt = new Date().toISOString();
  await store.putExact({ ...rule, content: raised, updatedAt }); // (2)

  const rules = await store.search({
    text: "refunds approval",
    scopes: ["workspace"],
    workspaceId: "acme",
    tags: ["support"], // (3)
    kinds: ["procedural"] // (4)
  });
  const removed = await store.delete(rule.id); // (5)
  const left = await store.list("workspace"); // (6)
  return { rules, removed, left };
}

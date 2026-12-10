// A small record store for the consolidation option examples: two identical records (so a plan
// proposes a prune) and one other, with its snapshot bundle and a plan made from it.
import { createMemoryConsolidationPlanFromBundle, InMemoryMemoryStore } from "@omega/memory";

export async function duplicateStore() {
  const store = new InMemoryMemoryStore();
  const scope = { scope: "workspace", workspaceId: "acme" } as const;
  const contents = ["Refunds need a receipt.", "Refunds need a receipt.", "Ship on Fridays."];
  for (const content of contents) {
    await store.put({ ...scope, kind: "semantic", content, tags: [], importance: 0.6 });
  }
  const bundle = await store.exportSnapshot({ label: "nightly" });
  const plan = createMemoryConsolidationPlanFromBundle(bundle);
  return { store, bundle, plan };
}

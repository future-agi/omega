// MemoryConsolidationOptions: what a plan proposes. Old working memory is archived, important old
// episodes are replayed, duplicates are pruned; each threshold moves which records qualify.
import { createMemoryConsolidationPlanFromBundle, InMemoryMemoryStore } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const scope = { scope: "workspace", workspaceId: "acme" } as const;
  const put = (kind: "working" | "episodic" | "semantic", content: string, importance: number) =>
    store.put({ ...scope, kind, content, tags: [], importance });
  await put("working", "Draft stand-up agenda.", 0.1);
  await put("episodic", "Escalation solved by refund.", 0.9);
  await put("semantic", "Refunds need a receipt.", 0.6);
  await put("semantic", "Refunds need a receipt.", 0.6);
  const bundle = await store.exportSnapshot();
  const now = new Date(Date.now() + 30 * 86_400_000).toISOString(); // (1)
  const kinds = (options = {}) =>
    createMemoryConsolidationPlanFromBundle(bundle, { now, ...options })
      .actions.map((action) => action.kind)
      .sort();

  const plan = createMemoryConsolidationPlanFromBundle(bundle, {
    now,
    reviewerId: "ops-lead", // (2)
    reason: "monthly rest cycle"
  });
  return {
    defaults: kinds(),
    youngWorking: kinds({ maxWorkingMemoryAgeMs: 365 * 86_400_000 }), // (3)
    strictReplay: kinds({ replayImportanceThreshold: 0.95 }),
    keepDuplicates: kinds({ pruneDuplicateContent: false }), // (4)
    recorded: { reviewerId: plan.reviewerId, reason: plan.reason }
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());

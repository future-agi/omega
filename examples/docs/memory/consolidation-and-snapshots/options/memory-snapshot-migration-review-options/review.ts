// MemorySnapshotMigrationReviewOptions: a migration between two snapshots is gated. A deletion is
// a destructive change: the review stays pending until that gate is listed in `reviewedGates`.
import {
  createMemorySnapshotMigrationReview,
  diffMemorySnapshotBundles,
  evaluateMemorySnapshotMigrationApply,
  InMemoryMemoryStore
} from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const scope = { scope: "workspace", workspaceId: "acme" } as const;
  const put = (content: string) =>
    store.put({ ...scope, kind: "semantic", content, tags: [], importance: 0.5 });
  const old = await put("Net 45.");
  const from = await store.exportSnapshot();
  await store.delete(old.id);
  await put("Net 30.");
  const diff = diffMemorySnapshotBundles(from, await store.exportSnapshot());

  const unreviewed = createMemorySnapshotMigrationReview(diff); // (1)
  const reviewed = createMemorySnapshotMigrationReview(diff, {
    reviewedGates: ["destructive_changes_reviewed"], // (2)
    reviewerId: "ops-lead",
    reason: "payment terms changed"
  });
  const pending = (review: typeof reviewed) =>
    review.gates.filter((gate) => gate.status !== "passed").map((gate) => gate.name);
  return {
    unreviewed: { status: unreviewed.status, pending: pending(unreviewed) },
    reviewed: { status: reviewed.status, pending: pending(reviewed) },
    decision: evaluateMemorySnapshotMigrationApply(reviewed).status // (3)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());

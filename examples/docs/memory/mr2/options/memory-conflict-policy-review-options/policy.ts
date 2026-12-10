// MemoryConflictPolicyReviewOptions: how createMemoryConflictPolicyReview turns a conflict review
// into passed, review_required or blocked, gate by gate.
import {
  InMemoryMemoryStore,
  createMemoryConflictPolicyReview,
  createMemoryConflictReview,
  type MemoryConflictPolicyReview,
  type MemoryConflictPolicyReviewOptions
} from "@omega/memory";

async function storeWithConflicts() {
  const store = new InMemoryMemoryStore();
  const note = (content: string) =>
    store.put({ scope: "workspace", workspaceId: "acme", content, tags: [], importance: 0.5 });
  const yes = await note("Refunds need a receipt.");
  const no = await note("Refunds need no receipt.");
  await store.createLink({ sourceId: no.id, targetId: yes.id, kind: "contradicts" });
  let previous = await note("Price list v1.");
  for (let version = 2; version <= 6; version += 1) {
    const next = await note(`Price list v${version}.`);
    await store.createLink({ sourceId: next.id, targetId: previous.id, kind: "updates" });
    previous = next;
  }
  return store;
}

export async function main() {
  const store = await storeWithConflicts(); // (1)
  const review = createMemoryConflictReview({
    records: await store.list(), blocks: [], links: await store.listLinks()
  });
  const allClusters = review.clusters.map((cluster) => cluster.id);
  const policies: Record<string, MemoryConflictPolicyReviewOptions> = {
    "defaults": {}, // (2)
    "mode strict": { mode: "strict" },
    "maxOpenContradictions 1": { maxOpenContradictions: 1 },
    "maxClusterSize 5": { maxClusterSize: 5 },
    "every cluster reviewed": { maxOpenContradictions: 1, reviewedClusterIds: allClusters }, // (3)
    "reviewer recorded": { reviewerId: "dana", reason: "weekly", metadata: { run: 7 } } // (4)
  };
  const show = (policy: MemoryConflictPolicyReview) =>
    `${policy.status} (${policy.risk}) ` + policy.gates.map((gate) => gate.status).join(" ");
  const names = createMemoryConflictPolicyReview(review).gates.map((gate) => gate.name);
  console.log(`gates: ${names.join(" ")}`);
  const results: Record<string, MemoryConflictPolicyReview> = {};
  for (const [label, options] of Object.entries(policies)) {
    results[label] = createMemoryConflictPolicyReview(review, options);
    console.log(`${label}: ${show(results[label]!)}`);
  }

  const [record] = await store.list();
  const gone = "memory-that-was-deleted";
  await store.createLink({ sourceId: record!.id, targetId: gone, kind: "contradicts" });
  const stale = createMemoryConflictReview({
    records: await store.list(), blocks: [], links: await store.listLinks()
  });
  const budget = { maxOpenContradictions: 9 };
  const missing = {
    "missing endpoint": createMemoryConflictPolicyReview(stale, budget), // (5)
    "allowMissingEndpoints": createMemoryConflictPolicyReview(stale, {
      ...budget, allowMissingEndpoints: true
    })
  };
  for (const [label, policy] of Object.entries(missing)) console.log(`${label}: ${show(policy)}`);
  return { review, results, missing };
}

if (process.argv[1] === import.meta.filename) await main();

// MemoryConflictReviewInput: the store state createMemoryConflictReview reads. `options` narrows
// the review to one tenant; `includeResolved` brings back links already settled.
import {
  InMemoryMemoryStore,
  createMemoryConflictReview,
  type MemoryConflictReview,
  type MemoryLinkKind,
  type MemoryRecord
} from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const note = (workspaceId: string, content: string) =>
    store.put({ scope: "workspace", workspaceId, content, tags: [], importance: 0.5 });
  const receipt = await note("acme", "Refunds need a receipt.");
  const noReceipt = await note("acme", "Refunds need no receipt.");
  const photo = await note("acme", "Refunds need a receipt and a photo.");
  const oldRule = await note("acme", "Refunds need a manager.");
  const draft = await note("acme", "Refunds are handled by email.");
  const globexA = await note("globex", "Ship on Mondays.");
  const globexB = await note("globex", "Ship on Fridays.");
  const link = (source: MemoryRecord, target: MemoryRecord, kind: MemoryLinkKind) =>
    store.createLink({ sourceId: source.id, targetId: target.id, kind });

  await link(noReceipt, receipt, "contradicts"); // (1)
  await link(photo, receipt, "updates");
  await link(globexB, globexA, "contradicts");
  await link(draft, receipt, "contradicts");
  await store.delete(draft.id); // (2)
  await store.createLink({ sourceId: oldRule.id, targetId: receipt.id, kind: "contradicts",
    metadata: { resolvedAt: "2026-09-20T10:00:00.000Z" } }); // (3)
  await link(photo, oldRule, "supports"); // (4)

  const state = {
    records: await store.list(), // (5)
    blocks: await store.listBlocks(),
    links: await store.listLinks()
  };
  const reviews = {
    everything: createMemoryConflictReview(state),
    acme: createMemoryConflictReview({ ...state, options: { workspaceId: "acme" } }), // (6)
    "acme, resolved too": createMemoryConflictReview({
      ...state, options: { workspaceId: "acme" }, includeResolved: true // (7)
    })
  };
  const describe = ({ stats }: MemoryConflictReview) =>
    `${stats.total} conflicts (${stats.contradictions} contradictions, ` +
    `${stats.supersessions} supersessions), ${stats.missingEndpoints} missing endpoint, ` +
    `${stats.resolvedLinks} resolved link, ${stats.clusters} clusters`;
  for (const [label, review] of Object.entries(reviews)) {
    console.log(`${label}: ${describe(review)}`);
  }
  return reviews;
}

if (process.argv[1] === import.meta.filename) await main();

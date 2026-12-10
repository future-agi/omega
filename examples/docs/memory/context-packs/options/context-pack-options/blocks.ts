// `blocks`: shared memory blocks, placed before the records and never dropped for budget.
import {
  InMemoryMemoryStore,
  buildContextPack,
  renderContextPack,
  type ContextPackBlockEntry
} from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  await store.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 1,
    content: "A refund goes back to the original card." });
  await store.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 1,
    content: "The refund window closes after 90 days." });
  const rules = await store.createBlock({
    label: "house-rules",
    content: "Never promise a refund date.",
    scope: "workspace",
    workspaceId: "acme"
  });
  const blocks: ContextPackBlockEntry[] = [{
    citation: `block:${rules.id}`,
    block: rules,
    estimatedTokens: Math.ceil(rules.content.length / 4), // (1)
    reason: "support rules"
  }];

  const query = { text: "refund", scopes: ["workspace" as const], workspaceId: "acme" };
  const results = await store.search(query);
  const pack = buildContextPack(results, { blocks, tokenBudget: 10 }); // (2)
  console.log(renderContextPack(pack));
  return pack;
}

if (process.argv[1] === import.meta.filename) await main();

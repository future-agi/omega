// The memory model in one store: a record, a block, a link between them, the operation log that
// recorded all three, and a search that admits before it ranks.
import { InMemoryMemoryStore } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const record = await store.put({
    scope: "workspace", // (1)
    workspaceId: "acme",
    kind: "procedural",
    content: "Invoices above 50,000 USD need a second signature.",
    tags: ["finance"],
    importance: 0.9
  });
  const block = await store.createBlock({
    label: "tone", // (2)
    content: "Answer finance questions formally.",
    scope: "workspace",
    workspaceId: "acme"
  });
  const link = await store.createLink({
    sourceId: block.id,
    targetId: record.id,
    kind: "about" // (3)
  });

  const query = { text: "invoice second signature", scopes: ["workspace" as const] };
  const forAcme = await store.search({ ...query, workspaceId: "acme" }); // (4)
  const forNobody = await store.search(query);
  const operations = await store.listOperations(); // (5)

  const { scope, kind, content, importance } = record;
  console.log(`record: [${scope}/${kind}] ${content} importance=${importance}`);
  console.log(`block: ${block.label} v${block.version}; link: ${link.kind} weight=${link.weight}`);
  const score = forAcme[0]?.score.toFixed(2);
  console.log(`acme search: ${forAcme.length} hit, score ${score}; no tenant: ${forNobody.length}`);
  console.log(`operations: ${operations.map((operation) => operation.kind).join(", ")}`);
}

if (process.argv[1] === import.meta.filename) await main();

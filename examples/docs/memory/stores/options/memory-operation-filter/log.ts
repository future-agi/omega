// MemoryOperationFilter: which operation-log entries listOperations returns. Every field is an
// exact match, the fields combine, and limit keeps the newest matching entries.
import { InMemoryMemoryStore, type MemoryOperationFilter } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const fact = (content: string) =>
    ({ scope: "global" as const, content, tags: [], importance: 0.5 });
  const bot = { agentId: "support-bot", userId: "ada" }; // (1)
  const kept = await store.put(fact("Refunds take five days."), { actor: bot });
  const dropped = await store.put(fact("Refunds take ten days."));
  await store.delete(dropped.id, { actor: { userId: "grace" } });
  const tone = { label: "tone", content: "Be brief.", scope: "global" as const };
  const block = await store.createBlock(tone, bot);
  const link = await store.createLink({ sourceId: block.id, targetId: kept.id, kind: "about" });

  const kinds = async (filter?: MemoryOperationFilter) =>
    (await store.listOperations(filter)).map((operation) => operation.kind);
  return {
    all: await kinds(),
    puts: await kinds({ kind: "record.put" }),
    byBot: await kinds({ actorAgentId: "support-bot" }), // (2)
    byGrace: await kinds({ actorUserId: "grace" }),
    aboutDropped: await kinds({ memoryId: dropped.id }), // (3)
    aboutBlock: await kinds({ blockId: block.id }),
    aboutLink: await kinds({ linkId: link.id }),
    lastTwo: await kinds({ limit: 2 }), // (4)
    lastPut: (await store.listOperations({ kind: "record.put", limit: 1 }))[0]?.memoryId,
    droppedId: dropped.id
  };
}

if (process.argv[1] === import.meta.filename) await main();

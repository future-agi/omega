// `vectorCache`: keep candidate vectors across embedder instances (in practice, across processes).
import {
  createMemoryEventLog,
  createMemoryScopeRef,
  createMemoryVectorStore,
  packContextWithRecall,
  type MemoryEmbedder
} from "@omega/memory";

export async function main() {
  const log = createMemoryEventLog();
  const scope = createMemoryScopeRef({ id: "ops", scope: "workspace", workspaceId: "acme" });
  const producer = { id: "ops-bot", source: "learning" } as const;
  const candidates = ["Deploys run from the release branch.", "Roll back with the undo command."]
    .map((text) => log.append({ kind: "claim", scope, producer, content: { text } }));

  let embedCalls = 0;
  const newEmbedder = (): MemoryEmbedder => ({
    id: "length-v1", // (1)
    embed: (text) => {
      embedCalls += 1;
      return [text.length, 1];
    }
  });
  const recall = (embedder: MemoryEmbedder, vectorCache = createMemoryVectorStore()) =>
    packContextWithRecall(candidates, {
      tokenBudget: 200, now: new Date().toISOString(), log, query: "deploy", embedder, vectorCache
    });

  const shared = createMemoryVectorStore(); // (2)
  await recall(newEmbedder(), shared);
  embedCalls = 0;
  await recall(newEmbedder(), shared);
  const withCache = embedCalls; // (3)
  embedCalls = 0;
  await recall(newEmbedder());
  return { withCache, withoutCache: embedCalls };
}

if (process.argv[1] === import.meta.filename) console.log(await main());

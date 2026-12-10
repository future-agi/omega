// `semantic` and `relational`: precomputed relevance added to the decay score of each candidate.
import { createMemoryEventLog, createMemoryScopeRef, packContext } from "@omega/memory";

export async function main() {
  const log = createMemoryEventLog();
  const scope = createMemoryScopeRef({ id: "ops", scope: "workspace", workspaceId: "acme" });
  const producer = { id: "ops-bot", source: "learning" } as const;
  const remember = (text: string, recordedAt: string) =>
    log.append({ kind: "claim", scope, producer, recordedAt, content: { text } });
  const runbook = remember("The crash-loop runbook is in the wiki.", "2026-08-25T09:00:00.000Z");
  const cake = remember("There is cake in the break room.", "2026-09-24T09:00:00.000Z");
  const base = { tokenBudget: 200, now: "2026-09-25T09:00:00.000Z", log };
  const order = (pack: ReturnType<typeof packContext>) => pack.items.map((item) => item.content);

  const decayOnly = packContext([runbook, cake], base); // (1)
  const semantic = packContext([runbook, cake], {
    ...base,
    semantic: {
      queryEmbedding: [1, 0],
      recordEmbeddings: new Map([[runbook.id, [1, 0]], [cake.id, [0, 1]]]) // (2)
    }
  });
  const relational = packContext([runbook, cake], {
    ...base,
    relational: { proximity: new Map([[runbook.id, 0.5]]), weight: 4 } // (3)
  });
  return { decayOnly: order(decayOnly), semantic: order(semantic), relational: order(relational) };
}

if (process.argv[1] === import.meta.filename) await main();

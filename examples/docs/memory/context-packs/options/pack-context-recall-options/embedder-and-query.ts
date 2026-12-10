// `embedder`, `query` and `semanticWeight`: packContextWithRecall embeds the query and candidates.
import {
  createMemoryEventLog,
  createMemoryScopeRef,
  packContextWithRecall,
  type MemoryEmbedder
} from "@omega/memory";

const WORDS = ["crash", "runbook", "cake"];
const embedder: MemoryEmbedder = {
  id: "word-presence-v1",
  embed: (text) => WORDS.map((word) => (text.toLowerCase().includes(word) ? 1 : 0)) // (1)
};

export async function main() {
  const log = createMemoryEventLog();
  const scope = createMemoryScopeRef({ id: "ops", scope: "workspace", workspaceId: "acme" });
  const producer = { id: "ops-bot", source: "learning" } as const;
  const remember = (text: string, recordedAt: string) =>
    log.append({ kind: "claim", scope, producer, recordedAt, content: { text } });
  const candidates = [
    remember("The crash-loop runbook is in the ops wiki.", "2026-08-25T09:00:00.000Z"),
    remember("There is cake in the break room.", "2026-09-24T09:00:00.000Z")
  ];
  const base = { tokenBudget: 200, now: "2026-09-25T09:00:00.000Z", log };
  const first = async (options: Parameters<typeof packContextWithRecall>[1]) =>
    (await packContextWithRecall(candidates, options)).items[0]?.content;

  const query = "why does the pod crash?";
  return {
    noQuery: await first({ ...base, embedder }), // (2)
    withQuery: await first({ ...base, embedder, query }), // (3)
    lowWeight: await first({ ...base, embedder, query, semanticWeight: 0.1 }) // (4)
  };
}

if (process.argv[1] === import.meta.filename) await main();

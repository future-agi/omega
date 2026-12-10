// Paraphrases merge only with embeddings. `runSemanticConsolidationCycle` embeds each candidate
// with the embedder you pass; without one it groups byte-identical content only.
import {
  createMemoryEventLog,
  createMemoryScopeRef,
  runConsolidationCycle,
  runSemanticConsolidationCycle,
  type MemoryEmbedder
} from "@omega/memory";

// A stand-in for a real embedder: both sentences about Friday releases map to nearby vectors.
const embedder: MemoryEmbedder = {
  id: "keyword-v1",
  embed: async (text) => (/friday/i.test(text) ? [1, 0.1] : [0, 1])
};

export async function main() {
  const log = createMemoryEventLog();
  const scope = createMemoryScopeRef({ id: "team:web", scope: "workspace", workspaceId: "web" });
  const producer = { id: "release-bot", source: "learning" } as const;
  for (const text of ["Ship the release on Fridays.", "Releases go out every Friday."]) {
    log.append({ kind: "observe", scope, producer, content: { text } });
  }
  const exact = runConsolidationCycle(log, { scope }); // (1)
  const semantic = await runSemanticConsolidationCycle(log, {
    scope,
    embedder, // (2)
    similarityThreshold: 0.9 // (3)
  });
  return {
    exact: exact.consolidatedCandidates.length,
    semantic: semantic.consolidatedCandidates.map((c) => c.consolidatedFrom.length)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());

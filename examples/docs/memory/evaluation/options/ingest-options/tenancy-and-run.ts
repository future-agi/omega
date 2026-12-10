/**
 * `IngestOptions`: which scope and tenant every corpus record is written under, and the run id that
 * marks the records in a shared store.
 */
import { InMemoryMemoryStore } from "@omega/memory";
import {
  assertNoHarnessTags,
  evalItemIdOf,
  ingestCorpus,
  type MemoryEvalCorpusItem
} from "@omega/memory/eval";

const said = (id: string, text: string, timestamp: string): MemoryEvalCorpusItem => ({
  id,
  sessionId: "s1",
  text,
  timestamp,
  speaker: "Ada"
});
const corpus = [
  said("d1", "Ada prefers metric units.", "8 May 2023"),
  said("d2", "Standup is at 10.", "9 May 2023")
];

export async function main() {
  const store = new InMemoryMemoryStore();
  const written = await ingestCorpus(store, corpus, {
    scope: "user", // (1)
    ownerId: "ada", // (2)
    sessionId: "eval-session",
    runId: "run-2026-09-25" // (3)
  });
  const records = await store.list("user");
  assertNoHarnessTags(records); // (4)
  return { written, records, ids: records.map(evalItemIdOf) };
}

if (process.argv[1] === import.meta.filename) await main();

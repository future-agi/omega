import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryEventLog, createMemoryScopeRef, runConsolidationCycle } from "@omega/memory";
import { main } from "./semantic.ts";

test("paraphrases stay apart without embeddings and merge with them", async () => {
  assert.deepEqual(await main(), { exact: 0, semantic: [2] });
});

test("precomputed eventEmbeddings merge at the threshold; a scope without an id is refused", () => {
  const log = createMemoryEventLog();
  const scope = createMemoryScopeRef({ id: "s", scope: "session", sessionId: "s" });
  const producer = { id: "p", source: "learning" } as const;
  const a = log.append({ kind: "observe", scope, producer, content: { text: "A" } });
  const b = log.append({ kind: "observe", scope, producer, content: { text: "B" } });
  const eventEmbeddings = new Map([[a.id, [1, 0]], [b.id, [0.99, 0.14]]]);
  assert.equal(runConsolidationCycle(log, { scope, eventEmbeddings, similarityThreshold: 0.999 }).consolidatedCandidates.length, 0);
  assert.equal(runConsolidationCycle(log, { scope, eventEmbeddings }).consolidatedCandidates.length, 1);
  assert.throws(() => runConsolidationCycle(log, { scope: { ...scope, id: " " } }), { code: "MMG_INVALID_SCOPE" });
});

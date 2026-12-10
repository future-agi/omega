// Two stores, one ranking law: the SQLite store returns exactly what the in-process store returns,
// records and scores included, because both hand their records to the same `searchMemoryRecords`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./one-law-two-stores.ts";

test("the in-process store and the SQLite store return byte-identical results", async (t) => {
  t.mock.method(console, "log", () => {});
  const { inMemory, inSqlite, identical } = await main();
  assert.equal(identical, true);
  assert.equal(inSqlite.length, inMemory.length);
  assert.ok(inSqlite.length >= 2, "the query reaches more than one record");
  assert.deepEqual(
    inSqlite.map((result) => result.record.id),
    inMemory.map((result) => result.record.id)
  );
  assert.equal(inSqlite[0]?.record.content, "Deploy freezes run from December 20 to January 3.");
  const signals = inSqlite[0]?.signals ?? {};
  assert.equal(signals.embedderId, "topics-v1", "the embedding leg ran in the SQLite store too");
  // The leg is ADDED to the base: no query word matches, so the base is importance (0.5 x 1) plus
  // recency (1 x 0.5) plus fresh usage decay (0.1) = 1.1 (embeddingReadmissionDecay), and each
  // score is that base plus the weighted cosine (signals round it to six decimals).
  for (const result of inSqlite) {
    const embedding = Number(result.signals?.embeddingScore);
    const readmission = Number(result.signals?.embeddingReadmissionDecay);
    assert.ok(embedding > 0);
    assert.ok(Math.abs(readmission - 1.1) < 1e-5);
    const base = result.score - embedding;
    assert.ok(Math.abs(base - readmission) < 1e-5, `base + leg for ${result.record.content}`);
  }
});

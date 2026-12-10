import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  MEMORY_LEARNED_V1_FEATURES,
  memoryLearnedV1Input,
  memoryLearnedV1PoolFeatures,
  type MemoryLearnedV1Feature,
  type MemoryLearnedV1Input
} from "./memory-rerank-learned-v1.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";
import type { MemoryQuery, MemoryRecord, MemorySearchResult } from "./types.js";

const NOW = "2026-11-09T00:00:00.000Z";
const FIRST = "Ada latest copper clocks";
const SECOND = "Where did Bea keep cedar maps?";
interface Identity { orgId: string; userId: string; workspaceId: string }
const A: Identity = { orgId: "org-a", userId: "user-a", workspaceId: "workspace-a" };

function query(text: string, identity: Identity = A): MemoryQuery {
  return {
    text, scopes: ["workspace"], orgId: identity.orgId,
    // MemoryRecord/MemoryQuery call the user's identity ownerId, not userId.
    ownerId: identity.userId, workspaceId: identity.workspaceId, now: NOW, limit: 50,
    retrieval: {
      strategy: "off", mode: "hybrid", selectionRerank: "learned-v1", selectionRerankPool: 50,
      rankFusion: true, rankFusionTies: "position", termSpecificity: false, rankResolution: false,
      replyPromotion: false, joinCompletion: false, lexicalAssociation: false, gistRescue: false,
      boundedQueryVariants: "off", keywordWeight: 1, entityWeight: 0, tagWeight: 0,
      importanceWeight: 0, recencyWeight: 0, exactPhraseWeight: 0, minScore: 0.1
    }
  };
}

interface Turn { content: string; speaker: string; sessionId: string; timestamp: string; turnIndex: number }
const OWN: readonly Turn[] = [
  { content: "Ada: copper clocks repaired on 1 March 2024.", speaker: "Ada", sessionId: "early", timestamp: "2024-03-01T00:00:00.000Z", turnIndex: 0 },
  { content: "Oren: copper clocks need polishing and careful winding in a protected workshop with detailed seasonal maintenance instructions.", speaker: "Oren", sessionId: "early", timestamp: "2024-03-01T00:00:00.000Z", turnIndex: 1 },
  { content: "Bea: copper clocks and cedar maps arrived yesterday.", speaker: "Bea", sessionId: "middle", timestamp: "2024-03-11T00:00:00.000Z", turnIndex: 4 },
  { content: "Bea: cedar maps in Paris.", speaker: "Bea", sessionId: "middle", timestamp: "2024-03-11T00:00:00.000Z", turnIndex: 5 },
  { content: "Mira: cedar maps describe a river and a distant mountain.", speaker: "Mira", sessionId: "late", timestamp: "2024-03-21T00:00:00.000Z", turnIndex: 7 }
];
// Overlapping query text, deliberately colliding source session keys, different date ranges,
// neighboring ordinals and query terms used as speaker names make a widened pool observable.
const NOISE: readonly Turn[] = [
  { content: "Copper: Ada latest copper clocks cedar maps on 1 January 1990.", speaker: "Copper", sessionId: "early", timestamp: "1990-01-01T00:00:00.000Z", turnIndex: 2 },
  { content: "Clocks: Ada latest copper clocks cedar maps with many additional words about routes repairs museums libraries and winding mechanisms.", speaker: "Clocks", sessionId: "middle", timestamp: "2090-01-01T00:00:00.000Z", turnIndex: 3 },
  { content: "Ada: latest copper clocks copper clocks cedar maps.", speaker: "Ada", sessionId: "foreign", timestamp: "2050-01-01T00:00:00.000Z", turnIndex: 9 }
];

async function seed(store: MemoryStore, turns: readonly Turn[], identity: Identity = A): Promise<MemoryRecord[]> {
  const records: MemoryRecord[] = [];
  for (const turn of turns) {
    records.push(await store.put({
      scope: "workspace", orgId: identity.orgId, ownerId: identity.userId,
      workspaceId: identity.workspaceId, content: turn.content, tags: [], importance: 0.5,
      metadata: { source: { conversationId: "shared-conversation", sessionId: turn.sessionId,
        speaker: turn.speaker, timestamp: turn.timestamp, turnIndex: turn.turnIndex } }
    }));
  }
  return records;
}

async function usingStores(kind: "memory" | "file", run: (create: () => MemoryStore) => Promise<void>): Promise<void> {
  const directory = kind === "file" ? await mkdtemp(path.join(tmpdir(), "memory-learned-v1-isolation-")) : undefined;
  let next = 0;
  const create = (): MemoryStore => {
    const options = { tenancy: "multi-tenant" as const, embedder: null, selector: null,
      vectorSource: null, lexical: false as const, graph: false as const };
    return directory === undefined ? new InMemoryMemoryStore(options)
      : new FileMemoryStore(path.join(directory, `store-${next++}.json`), options);
  };
  try { await run(create); }
  finally { if (directory !== undefined) await rm(directory, { recursive: true, force: true }); }
}

interface PoolRow {
  id: string;
  originalRank: number;
  retrievalScore: number;
  emittedScore: number;
  input: MemoryLearnedV1Input;
  feature: MemoryLearnedV1Feature;
}
interface Snapshot { ids: string[]; pool: PoolRow[] }

/** Reconstruct the complete pre-rerank pool from REAL search diagnostics, not learned order. */
function snapshot(rows: readonly MemorySearchResult[], text: string, expected: readonly MemoryRecord[], identity: Identity = A): Snapshot {
  expect(expected.length).toBeGreaterThan(1);
  expect(expected.length).toBeLessThanOrEqual(50);
  expect(rows).toHaveLength(expected.length);
  expect(new Set(rows.map((row) => row.record.id))).toEqual(new Set(expected.map((record) => record.id)));
  const ranked = rows.map((row, index) => {
    expect(row.record).toMatchObject({ scope: "workspace", orgId: identity.orgId,
      ownerId: identity.userId, workspaceId: identity.workspaceId });
    expect(row.dialogueGroup).toBeUndefined();
    const stamp = row.signals?.selectionRerank;
    if (stamp === null || typeof stamp !== "object" || Array.isArray(stamp)
        || stamp.version !== "learned-v1" || typeof stamp.originalRank !== "number"
        || typeof stamp.rerankRank !== "number" || typeof stamp.score !== "number") {
      throw new Error(`Missing learned-v1 search diagnostic for ${row.record.id}`);
    }
    expect(stamp.rerankRank).toBe(index + 1);
    expect(Number.isFinite(stamp.score)).toBe(true);
    return { row, originalRank: stamp.originalRank, emittedScore: stamp.score };
  }).sort((a, b) => a.originalRank - b.originalRank);
  expect(ranked.map((entry) => entry.originalRank)).toEqual(expected.map((_, index) => index + 1));
  const inputs = ranked.map(({ row, originalRank }) => {
    const input = memoryLearnedV1Input(row, originalRank);
    if (input === undefined) throw new Error(`Adapter rejected admitted row ${row.record.id}`);
    expect(input.legs?.lexical).toBeTruthy();
    expect(input.legs?.dense).toBeNull(); // No external embedder; lexical and fused ranges are live.
    expect(input.legs?.fused?.rank).toBe(originalRank);
    return input;
  });
  const features = memoryLearnedV1PoolFeatures(inputs, text);
  if (features === undefined) throw new Error("Admitted learned-v1 pool unexpectedly stood down");
  expect(features).toHaveLength(expected.length);
  const pool = ranked.map(({ row, originalRank, emittedScore }, index): PoolRow => {
    const feature = features[index]!;
    expect(feature.raw).toHaveLength(51);
    expect(feature.normalized).toHaveLength(51);
    expect([...feature.raw, ...feature.normalized, feature.score].every(Number.isFinite)).toBe(true);
    // Bind exported feature calculations to the actual store invocation, not just to themselves.
    expect(feature.score).toBe(emittedScore);
    return { id: row.record.id, originalRank, retrievalScore: row.score, emittedScore, input: inputs[index]!, feature };
  });
  const ids = rows.map((row) => row.record.id);
  expect(ids).toEqual([...pool].sort((a, b) => b.emittedScore - a.emittedScore || a.originalRank - b.originalRank).map((row) => row.id));
  return { ids, pool };
}

function featureIndex(name: string): number {
  const index = MEMORY_LEARNED_V1_FEATURES.indexOf(name);
  expect(index, name).toBeGreaterThanOrEqual(0);
  return index;
}
function raw(found: Snapshot, record: MemoryRecord, name: string): number {
  const row = found.pool.find((entry) => entry.id === record.id);
  if (row === undefined) throw new Error(`Expected pool record ${record.id}`);
  return row.feature.raw[featureIndex(name)]!;
}
function assertFirstPool(found: Snapshot, records: readonly MemoryRecord[]): void {
  for (const [index, sessionIndex, recency, adjacency, sameSession] of [
    [0, 0.5, 0, 0.5, 0.2], [1, 0.5, 0, 0.5, 0.2], [2, 1, 1, 0, 0.1]
  ] as const) {
    expect(raw(found, records[index]!, "sessionIndex")).toBe(sessionIndex);
    expect(raw(found, records[index]!, "sessionRecency")).toBe(recency);
    expect(raw(found, records[index]!, "top10Adjacency")).toBe(adjacency);
    expect(raw(found, records[index]!, "top10SameSession")).toBe(sameSession);
    expect(raw(found, records[index]!, "recentQuestionRecency")).toBe(recency);
  }
  for (const name of ["lexical.scoreMinMax", "fused.scoreMinMax", "e2.lexical"]) {
    expect(new Set(found.pool.map((row) => row.feature.raw[featureIndex(name)])).size, name).toBeGreaterThan(1);
  }
  expect(found.pool.some((row) => row.feature.raw[featureIndex("e2.speaker")]! > 0)).toBe(true);
}

/** Canary: admitting the actual foreign search inputs WOULD change A's pool features. */
function assertNoiseIsEffective(before: Snapshot, foreign: Snapshot): void {
  const contaminated = memoryLearnedV1PoolFeatures([...before.pool, ...foreign.pool].map((row) => row.input), FIRST);
  if (contaminated === undefined) throw new Error("Small contamination canary unexpectedly stood down");
  for (const name of ["sessionIndex", "sessionRecency", "top10SameSession", "e2.lexical"]) {
    const index = featureIndex(name);
    expect(before.pool.some((row, i) => row.feature.raw[index] !== contaminated[i]!.raw[index]), name).toBe(true);
  }
}

for (const kind of ["memory", "file"] as const) {
  describe(`learned-v1 admitted-pool isolation in the ${kind} store`, () => {
    it("keeps ordered ids, all 51 raw/normalized features and scores identical with foreign orgs, users and workspaces", async () => {
      await usingStores(kind, async (create) => {
        const store = create();
        const records = await seed(store, OWN);
        const expected = records.slice(0, 3);
        const before = snapshot(await store.search(query(FIRST)), FIRST, expected);
        assertFirstPool(before, records);
        const sealedBefore = JSON.stringify(before);
        // Each axis is challenged with the other ids equal; the joint tenant case is explicit too.
        const outsiders: readonly Identity[] = [
          { ...A, orgId: "org-b" }, { ...A, userId: "user-b" },
          { ...A, orgId: "org-b", userId: "user-b" }, { ...A, workspaceId: "workspace-b" }
        ];
        for (const identity of outsiders) {
          const foreign = await seed(store, NOISE, identity);
          const noise = snapshot(await store.search(query(FIRST, identity)), FIRST, foreign, identity);
          assertNoiseIsEffective(before, noise);
          const after = snapshot(await store.search(query(FIRST)), FIRST, expected);
          expect(after.ids).toEqual(before.ids);
          expect(after.pool.map((row) => row.feature)).toEqual(before.pool.map((row) => row.feature));
          // A serialized baseline cannot silently change if an implementation reuses mutable arrays.
          expect(JSON.stringify(after)).toBe(sealedBefore);
        }
      });
    });

    it("ignores a separate populated and searched store with overlapping text and identical identity/source keys", async () => {
      await usingStores(kind, async (create) => {
        const primary = create();
        const records = await seed(primary, OWN);
        const expected = records.slice(0, 3);
        const before = snapshot(await primary.search(query(FIRST)), FIRST, expected);
        assertFirstPool(before, records);
        const sealedBefore = JSON.stringify(before);
        // Construct the second instance AFTER the baseline; file stores use different real files.
        const separate = create();
        const foreign = await seed(separate, NOISE);
        expect(JSON.stringify(snapshot(await primary.search(query(FIRST)), FIRST, expected))).toBe(sealedBefore);
        const noise = snapshot(await separate.search(query(FIRST)), FIRST, foreign);
        assertNoiseIsEffective(before, noise);
        expect(JSON.stringify(snapshot(await primary.search(query(FIRST)), FIRST, expected))).toBe(sealedBefore);
        // Both kinds of distractor can coexist without influencing the primary pool.
        const elsewhere = { ...A, orgId: "org-b", userId: "user-b", workspaceId: "workspace-b" };
        const sameStoreForeign = await seed(primary, NOISE, elsewhere);
        snapshot(await primary.search(query(FIRST, elsewhere)), FIRST, sameStoreForeign, elsewhere);
        snapshot(await separate.search(query(FIRST)), FIRST, foreign);
        expect(JSON.stringify(snapshot(await primary.search(query(FIRST)), FIRST, expected))).toBe(sealedBefore);
      });
    });

    it("recomputes pool statistics for consecutive different queries and restores the first query without cross-request caching", async () => {
      await usingStores(kind, async (create) => {
        const store = create();
        const records = await seed(store, OWN);
        // No intervening helper invocation can refresh the context between these two searches.
        const firstRows = await store.search(query(FIRST));
        const secondRows = await store.search(query(SECOND));
        const second = snapshot(secondRows, SECOND, records.slice(2));
        const first = snapshot(firstRows, FIRST, records.slice(0, 3));
        assertFirstPool(first, records);
        for (const [index, sessionIndex, recency, adjacency, sameSession] of [
          [2, 0.5, 0, 0.5, 0.2], [3, 0.5, 0, 0.5, 0.2], [4, 1, 1, 0, 0.1]
        ] as const) {
          expect(raw(second, records[index]!, "sessionIndex")).toBe(sessionIndex);
          expect(raw(second, records[index]!, "sessionRecency")).toBe(recency);
          expect(raw(second, records[index]!, "top10Adjacency")).toBe(adjacency);
          expect(raw(second, records[index]!, "top10SameSession")).toBe(sameSession);
          expect(raw(second, records[index]!, "recentQuestionRecency")).toBe(0);
        }
        // Same record, different admitted neighbors: these are genuine pool changes, not just text changes.
        const shared = records[2]!;
        expect(raw(first, shared, "sessionIndex")).toBe(1);
        expect(raw(second, shared, "sessionIndex")).toBe(0.5);
        expect(raw(first, shared, "top10SameSession")).toBe(0.1);
        expect(raw(second, shared, "top10SameSession")).toBe(0.2);
        expect(raw(first, shared, "e2.lexical")).not.toBe(raw(second, shared, "e2.lexical"));
        const sealedFirst = JSON.stringify(first), sealedSecond = JSON.stringify(second);
        const replayFirst = await store.search(query(FIRST));
        const replaySecond = await store.search(query(SECOND));
        expect(JSON.stringify(snapshot(replayFirst, FIRST, records.slice(0, 3)))).toBe(sealedFirst);
        expect(JSON.stringify(snapshot(replaySecond, SECOND, records.slice(2)))).toBe(sealedSecond);
      });
    });
  });
}

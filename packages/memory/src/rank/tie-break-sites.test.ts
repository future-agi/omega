import { describe, expect, it } from "vitest";

import { createMemoryGraphIndex, MEMORY_GRAPH_UNGATED, memoryRecordGraphSource } from "../graph/index.js";
import { createBm25Index } from "../lexical/index.js";
import { fuseRankedLegs } from "./fusion.js";
import type { MemoryRecord } from "../types.js";

/** Ids as two builds might assign them: the same documents, opposite id order. */
const idsFor = (build: "first" | "second", names: readonly string[]) =>
  new Map(names.map((name, index) => [name, `mem_${String(build === "first" ? index : names.length - index).padStart(4, "0")}`] as const));
const NAMES = ["alpha", "bravo", "charlie", "delta"];
const byName = (ids: Map<string, string>) => (left: string, right: string) => {
  const name = (id: string) => [...ids].find(([, value]) => value === id)![0];
  return name(left).localeCompare(name(right));
};

describe("BM25 equal scores", () => {
  for (const build of ["first", "second"] as const) {
    it(`keep the same documents under a limit when the caller supplies a tie-break (ids ${build})`, () => {
      const ids = idsFor(build, NAMES);
      const index = createBm25Index();
      for (const name of NAMES) index.add(ids.get(name)!, "the deploy happens on friday");
      const admitted = new Set(ids.values());
      const kept = index.score("deploy friday", admitted, 2, byName(ids)).map((hit) => hit.id);
      expect(kept.map((id) => [...ids].find(([, value]) => value === id)![0])).toEqual(["alpha", "bravo"]);
    });
  }
  it("falls back to the id text without a tie-break, as before", () => {
    const index = createBm25Index();
    for (const id of ["b", "a", "c"]) index.add(id, "same words");
    expect(index.score("same words", new Set(["a", "b", "c"])).map((hit) => hit.id)).toEqual(["a", "b", "c"]);
  });
});

describe("fusion equal fused scores", () => {
  for (const build of ["first", "second"] as const) {
    it(`order by the caller's tie-break before the id (ids ${build})`, () => {
      const ids = idsFor(build, NAMES);
      const hits = NAMES.map((name) => ({ id: ids.get(name)!, score: 1 }));
      const fused = fuseRankedLegs([{ id: "leg", hits }], { ties: "average", tieBreak: byName(ids) });
      expect(fused.map((hit) => [...ids].find(([, value]) => value === hit.id)![0])).toEqual(NAMES);
    });
  }
});

describe("graph equal event scores", () => {
  for (const build of ["first", "second"] as const) {
    it(`keep the same events under maxEvents when the caller supplies a tie-break (ids ${build})`, async () => {
      const ids = idsFor(build, NAMES);
      const index = createMemoryGraphIndex();
      const records = NAMES.map((name) => ({
        id: ids.get(name)!, scope: "workspace", workspaceId: "w", content: `Alice discussed ${name} Falcon`, tags: [], importance: 0.5,
        createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
      }) as MemoryRecord);
      await index.ingest(records.map((record) => memoryRecordGraphSource(record)));
      const expansion = await index.expand("Alice", { visibility: MEMORY_GRAPH_UNGATED, maxEvents: 2, specificity: false, tieBreak: byName(ids) });
      expect(expansion.events).toHaveLength(2);
      expect(expansion.events.map((hit) => [...ids].find(([, value]) => value === hit.eventId)![0])).toEqual(["alpha", "bravo"]);
    });
  }
});

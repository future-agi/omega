/**
 * embodied-memory-loop-tombstone-export.test.ts
 *
 * Demoted sources are tombstoned, and a tombstone survives export() / import() so a host that saves state and
 * restarts can still restore a demoted source.
 */

import { describe, expect, it } from "vitest";
import { EmbodiedMemoryLoop, type EmbodiedMemoryLoopOptions } from "./embodied-memory-loop.js";
import { embeddingSimilarityPort } from "./brain-memory.js";
import type { MemoryEmbedder } from "@omega/memory/machinery";

const DIMS: ReadonlyArray<readonly string[]> = [
  ["rollback", "revert", "undo"],
  ["deploy", "deployment", "release", "production", "prod"],
  ["fail", "failure", "incident", "outage"]
];
const embedder: MemoryEmbedder = {
  id: "test.tombstone-export-embedder",
  embed: (text: string) => {
    const tokens = text.toLowerCase().split(/[^a-z0-9]+/g).filter(Boolean);
    return DIMS.map((d) => tokens.filter((t) => d.includes(t)).length);
  }
};

const START = Date.parse("2026-01-01T00:00:00.000Z");
const THRESHOLD = 5;

function makeLoop(startAt: { value: number } = { value: START }): { loop: EmbodiedMemoryLoop; advance: () => void } {
  const now = (): number => startAt.value;
  const options = {
    now,
    lifecycle: { now, backend: { now, similarity: embeddingSimilarityPort(embedder) } },
    consolidationPressureThreshold: THRESHOLD,
    consolidationMinClusterSize: 2,
    consolidationTagSimilarityThreshold: 0.2
  } as EmbodiedMemoryLoopOptions;
  return { loop: new EmbodiedMemoryLoop(options), advance: () => { startAt.value += 60_000; } };
}

async function fillAndConsolidate(loop: EmbodiedMemoryLoop, advance: () => void): Promise<void> {
  for (let i = 0; i < THRESHOLD; i += 1) {
    advance();
    await loop.remember({
      content: `deploy step ${i} production release incident rollback`,
      tags: ["deploy", "incident"],
      importance: 0.4
    });
  }
  await loop.consolidateIfDue();
}

describe("tombstones across export and import", () => {
  it("a demoted source can be restored after export, import into a fresh loop and restore", async () => {
    const first = makeLoop();
    await fillAndConsolidate(first.loop, first.advance);
    const demoted = first.loop.tombstones().map((t) => t.id);
    expect(demoted.length).toBeGreaterThan(0);

    const saved = JSON.parse(JSON.stringify(first.loop.export())) as ReturnType<EmbodiedMemoryLoop["export"]>;
    const second = makeLoop();
    second.loop.import(saved);

    expect(second.loop.tombstones().map((t) => t.id).sort()).toEqual([...demoted].sort());
    expect(second.loop.restore(demoted[0]!)).toBe(true);
    const live = second.loop.export().backendState.entries.map((e) => e.record.id);
    expect(live).toContain(demoted[0]);
  });

  it("an imported tombstone keeps its reason and its original time", async () => {
    const first = makeLoop();
    await fillAndConsolidate(first.loop, first.advance);
    const before = first.loop.tombstones();
    const second = makeLoop();
    second.loop.import(JSON.parse(JSON.stringify(first.loop.export())));
    expect(second.loop.tombstones()).toEqual(before);
  });

  it("the live backend export still leaves a tombstone out of its entries", async () => {
    const first = makeLoop();
    await fillAndConsolidate(first.loop, first.advance);
    const demoted = new Set(first.loop.tombstones().map((t) => t.id));
    const live = first.loop.export().backendState.entries.map((e) => e.record.id);
    for (const id of demoted) expect(live).not.toContain(id);
  });

  it("importing a state without tombstones leaves no tombstone held from before", async () => {
    const first = makeLoop();
    await fillAndConsolidate(first.loop, first.advance);
    const blank = makeLoop();
    const emptyState = blank.loop.export();
    first.loop.import(emptyState);
    expect(first.loop.tombstones()).toEqual([]);
  });

  it("an imported tombstone is purged past the retention horizon like a local one", async () => {
    const clock = { value: START };
    const first = makeLoop(clock);
    await fillAndConsolidate(first.loop, first.advance);
    const saved = JSON.parse(JSON.stringify(first.loop.export()));
    const second = makeLoop(clock);
    second.loop.import(saved);
    clock.value += 31 * 86_400_000;
    second.loop.rawLifecycle.store.purgeTombstones();
    expect(second.loop.tombstones()).toEqual([]);
  });
});

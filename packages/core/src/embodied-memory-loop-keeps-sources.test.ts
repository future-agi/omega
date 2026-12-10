/**
 * embodied-memory-loop-keeps-sources.test.ts
 *
 * The embodied memory loop demotes the episodic sources of a consolidation (tombstoned, restorable) unless the
 * operator sets an own data `consolidationDemoteSources: false`.
 */

import { describe, expect, it } from "vitest";
import {
  EmbodiedMemoryLoop,
  type EmbodiedMemoryLoopOptions
} from "./embodied-memory-loop.js";
import { embeddingSimilarityPort } from "./brain-memory.js";
import type { MemoryEmbedder } from "@omega/memory/machinery";

const DIMS: ReadonlyArray<readonly string[]> = [
  ["rollback", "revert", "undo"],
  ["deploy", "deployment", "release", "production", "prod"],
  ["fail", "failure", "incident", "outage"]
];
const embedder: MemoryEmbedder = {
  id: "test.keeps-sources-embedder",
  embed: (text: string) => {
    const tokens = text.toLowerCase().split(/[^a-z0-9]+/g).filter(Boolean);
    return DIMS.map((d) => tokens.filter((t) => d.includes(t)).length);
  }
};

const START = Date.parse("2026-01-01T00:00:00.000Z");
const THRESHOLD = 5;

function makeLoop(extra: Record<string, unknown> = {}): {
  loop: EmbodiedMemoryLoop;
  advance: () => void;
} {
  let t = START;
  const now = (): number => t;
  const options = {
    now,
    lifecycle: {
      now,
      backend: { now, similarity: embeddingSimilarityPort(embedder) }
    },
    consolidationPressureThreshold: THRESHOLD,
    consolidationMinClusterSize: 2,
    consolidationTagSimilarityThreshold: 0.2,
    ...extra
  } as EmbodiedMemoryLoopOptions;
  return { loop: new EmbodiedMemoryLoop(options), advance: () => { t += 60_000; } };
}

async function fill(loop: EmbodiedMemoryLoop, advance: () => void): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < THRESHOLD; i += 1) {
    advance();
    const r = await loop.remember({
      content: `deploy step ${i} production release incident rollback`,
      tags: ["deploy", "incident"],
      importance: 0.4
    });
    ids.push(r.id);
  }
  return ids;
}

function episodicIds(loop: EmbodiedMemoryLoop): string[] {
  return loop
    .export()
    .backendState.entries.filter((e) => e.tier === "episodic")
    .map((e) => e.record.id);
}

describe("embodied memory loop source demotion", () => {
  it("embodied consolidateIfDue demotes every source out of the live store and keeps it restorable", async () => {
    const { loop, advance } = makeLoop();
    const ids = await fill(loop, advance);
    const receipt = await loop.consolidateIfDue();
    expect(receipt.reason).toBe("pressure");
    expect(receipt.promotedSemanticCount).toBeGreaterThan(0);
    expect(receipt.demotedEpisodicCount).toBeGreaterThan(0);
    const remaining = episodicIds(loop);
    const tombstoned = loop.tombstones().map((t) => t.id);
    expect(tombstoned).toHaveLength(receipt.demotedEpisodicCount);
    for (const id of tombstoned) {
      expect(remaining).not.toContain(id);
      expect(ids).toContain(id);
    }
    expect(loop.restore(tombstoned[0]!)).toBe(true);
    expect(episodicIds(loop)).toContain(tombstoned[0]);
  });

  it("an own data consolidationDemoteSources: false keeps every source readable", async () => {
    const { loop, advance } = makeLoop({ consolidationDemoteSources: false });
    const ids = await fill(loop, advance);
    const receipt = await loop.consolidateIfDue();
    expect(receipt.demotedEpisodicCount).toBe(0);
    for (const id of ids) expect(episodicIds(loop)).toContain(id);
  });

  it("an inherited or accessor consolidationDemoteSources: false counts as absent and the getter never runs", async () => {
    let getterRuns = 0;
    const accessor: Record<string, unknown> = {};
    Object.defineProperty(accessor, "consolidationDemoteSources", {
      enumerable: true,
      get() {
        getterRuns += 1;
        return false;
      }
    });
    const inherited = Object.create({ consolidationDemoteSources: false }) as Record<
      string,
      unknown
    >;
    for (const source of [accessor, inherited]) {
      const { loop, advance } = makeLoop();
      // Rebuild with the hostile options object layered over the base options.
      let t = START;
      const now = (): number => t;
      Object.assign(source, {
        now,
        lifecycle: { now, backend: { now, similarity: embeddingSimilarityPort(embedder) } },
        consolidationPressureThreshold: THRESHOLD,
        consolidationMinClusterSize: 2,
        consolidationTagSimilarityThreshold: 0.2
      });
      void loop;
      void advance;
      const hostile = new EmbodiedMemoryLoop(source as EmbodiedMemoryLoopOptions);
      for (let i = 0; i < THRESHOLD; i += 1) {
        t += 60_000;
        await hostile.remember({
          content: `deploy step ${i} production release incident rollback`,
          tags: ["deploy", "incident"],
          importance: 0.4
        });
      }
      const receipt = await hostile.consolidateIfDue();
      expect(receipt.demotedEpisodicCount).toBeGreaterThan(0);
      expect(episodicIds(hostile).length).toBeLessThan(THRESHOLD);
    }
    expect(getterRuns).toBe(0);
  });

  it("rollback after a consolidation restores the exact pre-state", async () => {
    const { loop, advance } = makeLoop();
    await fill(loop, advance);
    const before = JSON.stringify(loop.export().backendState);
    const receipt = await loop.consolidateIfDue();
    expect(receipt.snapshotId).toBeDefined();
    expect(await loop.rollback(receipt.snapshotId!)).toBe(true);
    expect(JSON.stringify(loop.export().backendState)).toBe(before);
  });

  it("consolidationDemoteSources: true is accepted", () => {
    expect(() => makeLoop({ consolidationDemoteSources: true })).not.toThrow();
  });
});

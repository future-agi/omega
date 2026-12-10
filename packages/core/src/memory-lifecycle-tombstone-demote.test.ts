import { describe, expect, it } from "vitest";
import { MemoryLifecycle, type ConsolidateOptions } from "./memory-lifecycle.js";
import { EmbodiedMemoryLoop, type EmbodiedMemoryLoopOptions } from "./embodied-memory-loop.js";

const START = Date.parse("2026-03-01T00:00:00.000Z");
const RECONCILE = { minClusterSize: 2, tagSimilarityThreshold: 0.2 };
const SOURCE_IDS = ["ep1", "ep2", "ep3"];

async function seeded(): Promise<MemoryLifecycle> {
  const now = () => START;
  const life = new MemoryLifecycle({ now, backend: { now } });
  for (const [index, id] of SOURCE_IDS.entries()) {
    await life.write({ id, content: `deploy step ${index + 1}: production release incident detail`, tags: ["deploy", "incident"] });
  }
  return life;
}

const liveIds = (life: MemoryLifecycle): string[] => life.store.exportState().entries.map((e) => e.record.id);

describe("consolidation demotes its sources by default, through a recoverable tombstone", () => {
  it("enact with no demoteSources demotes the sources and tombstones them", async () => {
    const life = await seeded();
    const receipt = await life.consolidate({ enact: true, reconcile: RECONCILE });
    expect(receipt.demotedEpisodicIds.length).toBeGreaterThan(0);
    for (const id of receipt.demotedEpisodicIds) expect(liveIds(life)).not.toContain(id);
    expect(life.store.listTombstones().map((t) => t.id).sort()).toEqual([...receipt.demotedEpisodicIds].sort());
    const hits = (await life.activate("deploy production release incident", 10)).hits.map((h) => h.id);
    for (const id of receipt.demotedEpisodicIds) expect(hits).not.toContain(id);
  });

  it("an own data false keeps every source and writes no tombstone; inherited and accessor values count as absent", async () => {
    const life = await seeded();
    const receipt = await life.consolidate({ enact: true, demoteSources: false, reconcile: RECONCILE });
    expect(receipt.demotedEpisodicIds).toEqual([]);
    expect(life.store.listTombstones()).toEqual([]);
    for (const id of SOURCE_IDS) expect(liveIds(life)).toContain(id);

    const inheritedLife = await seeded();
    const inherited = Object.create({ demoteSources: false }) as ConsolidateOptions;
    Object.assign(inherited, { enact: true, reconcile: RECONCILE });
    expect((await inheritedLife.consolidate(inherited)).demotedEpisodicIds.length).toBeGreaterThan(0);

    const accessorLife = await seeded();
    let reads = 0;
    const accessor = { enact: true, reconcile: RECONCILE } as { enact: boolean; reconcile: typeof RECONCILE; demoteSources?: boolean };
    Object.defineProperty(accessor, "demoteSources", { enumerable: true, get: () => { reads += 1; return false; } });
    expect((await accessorLife.consolidate(accessor)).demotedEpisodicIds.length).toBeGreaterThan(0);
    expect(reads).toBe(0);
  });

  it("a demoted source can be restored from its tombstone", async () => {
    const life = await seeded();
    const receipt = await life.consolidate({ enact: true, reconcile: RECONCILE });
    const id = receipt.demotedEpisodicIds[0]!;
    expect(life.store.restore(id)).toBe(true);
    expect(liveIds(life)).toContain(id);
  });

  it("rollback puts the sources back live and leaves no tombstone behind", async () => {
    const life = await seeded();
    const receipt = await life.consolidate({ enact: true, reconcile: RECONCILE });
    expect(await life.rollback(receipt.snapshotId!)).toBe(true);
    for (const id of SOURCE_IDS) expect(liveIds(life)).toContain(id);
    expect(life.store.listTombstones()).toEqual([]);
  });

  it("erasing a demoted source removes its tombstone: it can no longer be restored", async () => {
    const life = await seeded();
    const receipt = await life.consolidate({ enact: true, reconcile: RECONCILE });
    const id = receipt.demotedEpisodicIds[0]!;
    expect(life.store.erase([id])).toEqual({ live: 0, tombstones: 1 });
    expect(life.store.restore(id)).toBe(false);
  });

  it("advisory consolidation still mutates nothing", async () => {
    const life = await seeded();
    const before = JSON.stringify(life.store.exportState());
    await life.consolidate({ reconcile: RECONCILE });
    expect(JSON.stringify(life.store.exportState())).toBe(before);
    expect(life.store.listTombstones()).toEqual([]);
  });
});

describe("embodied loop demotes consolidated sources through tombstones by default", () => {
  async function filled(options: EmbodiedMemoryLoopOptions = {}): Promise<EmbodiedMemoryLoop> {
    const loop = new EmbodiedMemoryLoop({ consolidationPressureThreshold: 2, now: () => START, ...options });
    for (let i = 0; i < 3; i += 1) {
      await loop.remember({ content: `deploy step ${i + 1}: production release incident detail`, tags: ["deploy", "incident"], importance: 0.4 });
    }
    return loop;
  }

  it("consolidationDemoteSources: true is no longer refused", () => {
    expect(() => new EmbodiedMemoryLoop({ consolidationDemoteSources: true })).not.toThrow();
  });

  it("consolidateIfDue demotes sources by default and they are restorable from the tombstone", async () => {
    const loop = await filled();
    const receipt = await loop.consolidateIfDue();
    expect(receipt.demotedEpisodicCount).toBeGreaterThan(0);
    const tombstoned = loop.tombstones();
    expect(tombstoned.length).toBe(receipt.demotedEpisodicCount);
    expect(loop.restore(tombstoned[0]!.id)).toBe(true);
  });

  it("an own data false keeps every source", async () => {
    const loop = await filled({ consolidationDemoteSources: false });
    const receipt = await loop.consolidateIfDue();
    expect(receipt.demotedEpisodicCount).toBe(0);
    expect(loop.tombstones()).toEqual([]);
  });
});

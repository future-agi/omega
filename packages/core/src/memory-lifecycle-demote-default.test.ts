import { describe, expect, it } from "vitest";
import { MemoryLifecycle, type ConsolidateOptions } from "./memory-lifecycle.js";

const START = Date.parse("2026-03-01T00:00:00.000Z");
const RECONCILE = { minClusterSize: 2, tagSimilarityThreshold: 0.2 };
const SOURCE_IDS = ["ep1", "ep2", "ep3"];

async function seeded(): Promise<MemoryLifecycle> {
  const clock = { now: () => START };
  const life = new MemoryLifecycle({ now: clock.now, backend: { now: clock.now } });
  for (const [index, id] of SOURCE_IDS.entries()) {
    await life.write({ id, content: `deploy step ${index + 1}: production release incident detail`, tags: ["deploy", "incident"] });
  }
  return life;
}

function ids(life: MemoryLifecycle): string[] {
  return life.store.exportState().entries.map((entry) => entry.record.id);
}

describe("consolidate demotes source records unless demoteSources is an own data false", () => {
  it("consolidate without demoteSources demotes every source item out of recall", async () => {
    const life = await seeded();
    const receipt = await life.consolidate({ enact: true, reconcile: RECONCILE });
    expect(receipt.enacted).toBe(true);
    expect(receipt.promotedSemanticIds.length).toBeGreaterThan(0);
    expect([...receipt.demotedEpisodicIds].sort()).toEqual([...SOURCE_IDS].sort());
    const present = ids(life);
    for (const id of SOURCE_IDS) expect(present).not.toContain(id);
    for (const id of receipt.promotedSemanticIds) expect(present).toContain(id);
    const hitIds = (await life.activate("deploy production release incident", 10)).hits.map((hit) => hit.id);
    for (const id of SOURCE_IDS) expect(hitIds).not.toContain(id);
  });

  it("demoteSources: false keeps every source too", async () => {
    const life = await seeded();
    const receipt = await life.consolidate({ enact: true, demoteSources: false, reconcile: RECONCILE });
    expect(receipt.demotedEpisodicIds).toEqual([]);
    for (const id of SOURCE_IDS) expect(ids(life)).toContain(id);
  });

  it("an inherited or accessor demoteSources: false counts as absent, so sources are still demoted and the getter never runs", async () => {
    const inheritedLife = await seeded();
    const inherited = Object.create({ demoteSources: false }) as ConsolidateOptions;
    Object.assign(inherited, { enact: true, reconcile: RECONCILE });
    const inheritedReceipt = await inheritedLife.consolidate(inherited);
    expect(inheritedReceipt.demotedEpisodicIds.length).toBe(SOURCE_IDS.length);

    const accessorLife = await seeded();
    let reads = 0;
    const accessor = { enact: true, reconcile: RECONCILE } as { enact: boolean; reconcile: typeof RECONCILE; demoteSources?: boolean };
    Object.defineProperty(accessor, "demoteSources", { enumerable: true, get: () => { reads += 1; return false; } });
    const accessorReceipt = await accessorLife.consolidate(accessor);
    expect(accessorReceipt.demotedEpisodicIds.length).toBe(SOURCE_IDS.length);
    expect(reads).toBe(0);
  });

  it("an explicit demoteSources: true demotes, and rollback restores", async () => {
    const life = await seeded();
    const receipt = await life.consolidate({ enact: true, demoteSources: true, reconcile: RECONCILE });
    expect(receipt.demotedEpisodicIds.length).toBeGreaterThan(0);
    const present = ids(life);
    for (const id of receipt.demotedEpisodicIds) expect(present).not.toContain(id);
    for (const id of receipt.promotedSemanticIds) expect(present).toContain(id);
    expect(await life.rollback(receipt.snapshotId!)).toBe(true);
    for (const id of SOURCE_IDS) expect(ids(life)).toContain(id);
  });

  it("advisory consolidation (enact absent) mutates nothing and returns the same proposal each time", async () => {
    const life = await seeded();
    const before = JSON.stringify(life.store.exportState());
    const first = await life.consolidate({ reconcile: RECONCILE });
    const second = await life.consolidate({ reconcile: RECONCILE, demoteSources: true });
    expect(first.enacted).toBe(false);
    expect(first.promotedSemanticIds).toEqual([]);
    expect(first.demotedEpisodicIds).toEqual([]);
    expect(JSON.stringify(life.store.exportState())).toBe(before);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });
});

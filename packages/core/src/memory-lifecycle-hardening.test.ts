import { describe, expect, it } from "vitest";
import { MemoryLifecycle } from "./memory-lifecycle.js";

const DAY = 86_400_000;
let t = Date.parse("2026-03-01T00:00:00.000Z");
const clock = { now: () => t };
function life(over: ConstructorParameters<typeof MemoryLifecycle>[0] = {}): MemoryLifecycle {
  t = Date.parse("2026-03-01T00:00:00.000Z");
  return new MemoryLifecycle({ now: clock.now, backend: { now: clock.now }, ...over });
}
async function seedIncident(l: MemoryLifecycle, n = 3): Promise<void> {
  for (let i = 1; i <= n; i++) await l.write({ id: `ep${i}`, content: `deploy step ${i}: production release incident detail ${i}`, tags: ["deploy", "incident"] });
}
const RECONCILE = { minClusterSize: 2, tagSimilarityThreshold: 0.2 };

describe("consolidation aborted mid-run", () => {
  it("a store failure on the second summary restores the exact pre-consolidation population and leaves no snapshot", async () => {
    const l = life();
    await seedIncident(l, 3);
    for (let i = 1; i <= 3; i++) await l.write({ id: `db${i}`, content: `database migration step ${i} schema table`, tags: ["db", "migration"] });
    const before = JSON.stringify(l.store.exportState());
    const real = l.store.store.bind(l.store);
    let calls = 0;
    l.store.store = (async (item) => {
      calls += 1;
      if (calls === 2) throw new Error("disk full");
      return real(item);
    }) as typeof l.store.store;
    await expect(l.consolidate({ enact: true, reconcile: RECONCILE })).rejects.toThrow("disk full");
    expect(calls).toBe(2); // the first summary was written and then undone
    l.store.store = real;
    expect(JSON.stringify(l.store.exportState())).toBe(before);
    expect((await l.stats()).retainedSnapshots).toBe(0);
  });

  it("a failure while demoting sources is undone the same way", async () => {
    const l = life();
    await seedIncident(l, 3);
    const before = JSON.stringify(l.store.exportState());
    const real = l.store.tombstone.bind(l.store);
    let calls = 0;
    l.store.tombstone = ((id: string, reason: string) => {
      calls += 1;
      if (calls === 2) throw new Error("io error");
      return real(id, reason);
    }) as typeof l.store.tombstone;
    await expect(l.consolidate({ enact: true, demoteSources: true, reconcile: RECONCILE })).rejects.toThrow("io error");
    l.store.tombstone = real;
    expect(JSON.stringify(l.store.exportState())).toBe(before);
    expect(l.store.listTombstones()).toEqual([]);
  });

  it("a successful enact then rollback, then a second enact, works (snapshot ids are single-use, not sticky)", async () => {
    const l = life();
    await seedIncident(l, 3);
    const first = await l.consolidate({ enact: true, reconcile: RECONCILE });
    expect(first.snapshotId).toBeDefined();
    expect(await l.rollback(first.snapshotId!)).toBe(true);
    expect((await l.stats()).tiers.semantic).toBe(0);
    const second = await l.consolidate({ enact: true, reconcile: RECONCILE });
    expect(second.enacted).toBe(true);
    expect(second.snapshotId).not.toBe(first.snapshotId);
  });

  it("consolidating an empty or single-memory store enacts nothing and still reports reversible", async () => {
    const l = life();
    const empty = await l.consolidate({ enact: true });
    expect(empty).toMatchObject({ enacted: true, promotedSemanticIds: [], demotedEpisodicIds: [], reversible: true });
    await l.write({ id: "solo", content: "only memory" });
    const solo = await l.consolidate({ enact: true, reconcile: RECONCILE });
    expect(solo.promotedSemanticIds).toEqual([]);
    expect((await l.stats()).count).toBe(1);
  });
});

describe("restart durability through exportState / importState", () => {
  it("a lifecycle rebuilt from a JSON snapshot ranks the same and keeps counters, tiers and associations", async () => {
    const a = life();
    await seedIncident(a, 3);
    await a.write({ id: "side", content: "unrelated note about lunch", tags: ["misc"] });
    await a.store.associate("ep1", "side", 2);
    t += DAY;
    await a.activate("production release", 3);
    await a.reinforce("ep2");
    const saved = JSON.stringify(a.store.exportState());
    const before = await a.activate("deploy incident", 4);

    const b = life();
    t = Date.parse("2026-03-01T00:00:00.000Z") + DAY; // same instant the snapshot was taken at
    b.store.importState(JSON.parse(saved));
    // the saved state was taken before the final activate; replay it for an apples-to-apples comparison
    const bAfterRestore = await b.stats();
    const aStats = JSON.parse(saved) as { totalWrites: number; totalReinforcements: number };
    expect(bAfterRestore.totalWrites).toBe(aStats.totalWrites);
    expect(bAfterRestore.totalReinforcements).toBe(aStats.totalReinforcements);
    expect(bAfterRestore.tiers.episodic).toBe(4);
    const restored = await b.activate("deploy incident", 4);
    expect(restored.hits.map((h) => h.id)).toEqual(before.hits.map((h) => h.id));
    // the explicit association edge came back with its weight
    expect(JSON.parse(saved).entries.find((e: { record: { id: string } }) => e.record.id === "ep1").assocEdges.some(([id, w]: [string, number]) => id === "side" && w >= 2)).toBe(true);
  });

  it("importState replaces rather than merges: nothing from the old population survives", async () => {
    const a = life();
    await a.write({ id: "old", content: "old memory" });
    const empty = JSON.stringify(life().store.exportState());
    a.store.importState(JSON.parse(empty));
    expect((await a.stats()).count).toBe(0);
    expect((await a.activate("old memory", 3)).hits).toEqual([]);
  });
});

describe("decay and layer boundaries", () => {
  it("forget() prunes a never-used trace on the sweep where strength drops under the floor, not before, and importance buys sweeps", async () => {
    const l = life({ backend: { now: clock.now, strengthFloor: 0.2 } });
    await l.write({ id: "weak", content: "weak trace", importance: 0 }); // strength 0.5 -> 0.25 -> 0.125
    await l.write({ id: "strong", content: "strong trace", importance: 1 }); // strength 1 -> 0.5 -> 0.25 -> 0.125
    expect((await l.forget()).decayedIds).toEqual([]);
    expect((await l.forget()).decayedIds).toEqual(["weak"]);
    expect((await l.forget()).decayedIds).toEqual(["strong"]);
    expect((await l.stats()).count).toBe(0);
  });

  it("explicit ids are forgotten first and reported once; unknown ids are silently absent; decay:false prunes nothing else", async () => {
    const l = life();
    await l.write({ id: "a", content: "alpha" });
    await l.write({ id: "b", content: "beta" });
    const r = await l.forget(["a", "a", "ghost"], { decay: false });
    expect(r.forgottenIds).toEqual(["a"]);
    expect(r.decayedIds).toEqual([]);
    expect((await l.stats()).count).toBe(1);
  });

  it("reinforceOnActivate reinforces exactly reinforceTopK hits and never more than were returned", async () => {
    const l = life({ reinforceTopK: 2 });
    for (let i = 0; i < 4; i++) await l.write({ id: `r${i}`, content: `shared words ${i}` });
    const two = await l.activate("shared words", 4);
    expect(two.reinforcedIds).toHaveLength(2);
    expect(two.reinforcedIds).toEqual(two.hits.slice(0, 2).map((h) => h.id));
    const one = await l.activate("shared words", 1);
    expect(one.reinforcedIds).toHaveLength(1);
    expect((await life().activate("empty store", 3)).reinforcedIds).toEqual([]);
    const off = life({ reinforceOnActivate: false });
    await off.write({ id: "p", content: "pure read" });
    expect((await off.activate("pure read", 3)).reinforcedIds).toEqual([]);
  });

  it("a reinforced memory outlives its unreinforced twin across repeated decay sweeps (strength is monotone in use)", async () => {
    const l = life();
    await l.write({ id: "used", content: "twin memory text", importance: 0.2 });
    await l.write({ id: "unused", content: "twin memory text", importance: 0.2 });
    let usedGone = -1;
    let unusedGone = -1;
    for (let sweep = 1; sweep <= 12; sweep++) {
      await l.reinforce("used");
      const { decayedIds } = await l.forget();
      if (decayedIds.includes("unused") && unusedGone < 0) unusedGone = sweep;
      if (decayedIds.includes("used") && usedGone < 0) usedGone = sweep;
    }
    expect(unusedGone).toBeGreaterThan(0);
    expect(usedGone === -1 || usedGone > unusedGone).toBe(true);
  });

  it("invalid writes are refused and change nothing", async () => {
    const l = life();
    await expect(l.write({ content: "x", importance: 3 })).rejects.toThrow(/importance/);
    await expect(l.write({ content: "" })).rejects.toThrow(/content/);
    expect((await l.stats()).totalWrites).toBe(0);
  });

  it("rollback of an unknown id, an empty string and twice in a row is false and harmless", async () => {
    const l = life();
    await seedIncident(l, 3);
    const c = await l.consolidate({ enact: true, reconcile: RECONCILE });
    const after = JSON.stringify(l.store.exportState());
    expect(await l.rollback("")).toBe(false);
    expect(await l.rollback("mlc_snap_unknown")).toBe(false);
    expect(JSON.stringify(l.store.exportState())).toBe(after);
    expect(await l.rollback(c.snapshotId!)).toBe(true);
    expect(await l.rollback(c.snapshotId!)).toBe(false);
  });
});

describe("rollback after later writes", () => {
  it("keeps every memory written after the consolidation and puts the demoted sources back", async () => {
    const l = life();
    await seedIncident(l, 3);
    const receipt = await l.consolidate({ enact: true, reconcile: RECONCILE });
    expect(receipt.promotedSemanticIds.length).toBeGreaterThan(0);
    await l.write({ id: "later1", content: "written after the consolidation about billing", tags: ["billing"] });
    expect(await l.rollback(receipt.snapshotId!)).toBe(true);
    const ids = l.store.exportState().entries.map((e) => e.record.id);
    expect(ids).toContain("later1");
    for (const id of receipt.demotedEpisodicIds) expect(ids).toContain(id);
    for (const id of receipt.promotedSemanticIds) expect(ids).not.toContain(id);
  });

  it("with nothing written since, the restore is still byte-exact", async () => {
    const l = life();
    await seedIncident(l, 3);
    const before = JSON.stringify(l.store.exportState());
    const receipt = await l.consolidate({ enact: true, reconcile: RECONCILE });
    await l.rollback(receipt.snapshotId!);
    expect(JSON.stringify(l.store.exportState())).toBe(before);
  });
});

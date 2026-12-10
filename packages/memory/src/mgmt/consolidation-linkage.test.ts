/**
 * Opt-in lawful clustering for the consolidation cycle: complete linkage (a group joins a cluster only when it clears the
 * threshold against EVERY member group), a medoid summary (the member closest to the rest, not the first), and a pure
 * chaining report. Defaults and every non-opt-in shape keep today's output.
 */

import { describe, expect, it, vi } from "vitest";

import { createMemoryScopeRef, type OmegaMemoryScopeRef } from "../contracts.js";
import { createMemoryEventLog, type MemoryEventLog } from "../event-log/index.js";
import * as mgmt from "./index.js";
import { CONSOLIDATED_FROM_KEY, runConsolidationCycle, type DeterministicConsolidationOptions } from "./index.js";

const scope: OmegaMemoryScopeRef = createMemoryScopeRef({ id: "scope-agent-a1", scope: "agent", orgId: "acme", agentId: "a1" });
const producer = { id: "worker-1", source: "learning" as const, agentId: "a1" };
const clock = () => "2026-01-01T00:00:00.000Z";

/** Unit vector at an angle: the cosine of two of them is cos of the angle between. */
const at = (degrees: number): number[] => [Math.cos((degrees * Math.PI) / 180), Math.sin((degrees * Math.PI) / 180)];

interface Fixture { readonly log: MemoryEventLog; readonly ids: string[]; readonly embeddings: Map<string, number[]> }
function fixture(items: ReadonlyArray<readonly [text: string, vector: number[]]>): Fixture {
  const log = createMemoryEventLog({ now: clock });
  const ids: string[] = [];
  const embeddings = new Map<string, number[]>();
  for (const [text, vector] of items) {
    const id = log.append({ kind: "observe", scope, producer, recordedAt: clock(), content: { text } }).id;
    ids.push(id); embeddings.set(id, vector);
  }
  return { log, ids, embeddings };
}
// A is the first group's representative. B and C each clear 0.86 against A (cosine 0.866) but not against each other
// (cosine 0.5): the greedy pass compares a group with the cluster's first representative only, so all three merge.
const chain = () => fixture([["A says x", at(0)], ["B says x too", at(30)], ["C says x again", at(-30)]]);

/** A cycle's output with ids replaced by the position of the input they name, so two logs compare byte for byte. */
function projection(run: Fixture, extra: object = {}) {
  // Own descriptors are copied, never read, so an accessor in `extra` stays unread until the cycle decides to.
  const options = Object.defineProperties(Object.assign(Object.create(Object.getPrototypeOf(extra)) as object, { scope, now: clock, eventEmbeddings: run.embeddings }),
    Object.getOwnPropertyDescriptors(extra)) as DeterministicConsolidationOptions;
  const report = runConsolidationCycle(run.log, options);
  const events = run.log.list();
  return report.consolidatedCandidates.map((candidate) => {
    const summary = events.find((event) => event.id === candidate.eventId)!;
    return { from: candidate.consolidatedFrom.map((id) => run.ids.indexOf(id)), text: summary.content?.text, lineage: (summary.metadata?.[CONSOLIDATED_FROM_KEY] as string[]).length };
  });
}

describe("linkage: complete", () => {
  it("default linkage merges B and C into A's cluster though B and C are far apart; complete linkage keeps C out", () => {
    expect(projection(chain())).toEqual([{ from: [0, 1, 2], text: "A says x", lineage: 3 }]);
    expect(projection(chain(), { linkage: "complete" })).toEqual([{ from: [0, 1], text: "A says x", lineage: 2 }]);
  });

  it("every cluster complete linkage makes has a minimum pairwise cosine at or above the threshold", () => {
    const run = chain();
    const report = runConsolidationCycle(run.log, { scope, now: clock, eventEmbeddings: run.embeddings, linkage: "complete" } as DeterministicConsolidationOptions);
    expect(report.consolidatedCandidates).toHaveLength(1);
    const chaining = mgmt.consolidationChainingReport(report.consolidatedCandidates.map((item) => item.consolidatedFrom), run.embeddings, 0.86);
    expect(chaining.clustersBelowTau).toBe(0);
    for (const cluster of chaining.clusters) expect(cluster.minPairwiseCosine).toBeGreaterThanOrEqual(0.86);
  });

  it("is deterministic: input order decides, and a group that fits no cluster starts its own", () => {
    const run = fixture([["A", at(0)], ["B", at(26)], ["C", at(-30)], ["D", at(-31)]]);
    // C and D are near each other and each clears the threshold against neither A nor B in full: they form the second cluster.
    expect(projection(run, { linkage: "complete" })).toEqual([{ from: [0, 1], text: "A", lineage: 2 }, { from: [2, 3], text: "C", lineage: 2 }]);
  });
});

describe("summaryContent: medoid", () => {
  it("the summary is the member with the highest mean cosine to the others, not the first; every member id is still cited", () => {
    // M1 is first; M2 and M3 are almost the same point, so M2 has the highest mean cosine (0.953 against M1's 0.9025 and M3's 0.949).
    const members = () => fixture([["M1", at(0)], ["M2", at(25)], ["M3", at(26)]]);
    expect(projection(members())).toEqual([{ from: [0, 1, 2], text: "M1", lineage: 3 }]);
    expect(projection(members(), { summaryContent: "medoid" })).toEqual([{ from: [0, 1, 2], text: "M2", lineage: 3 }]);
  });
});

describe("chaining report", () => {
  const vectors = new Map<string, number[]>([
    ["a", [1, 0]], ["b", [0.6, 0.8]], ["c", [0, 1]], ["d", [1, 0]], ["e", [1, 0]], ["f", [0, 1]]
  ]);
  it("reports each cluster and the run, on numbers worked out by hand", () => {
    const report = mgmt.consolidationChainingReport([["a", "b", "c"], ["d", "e"], ["f"]], vectors, 0.86);
    expect(report.clusters).toHaveLength(3);
    const [chained, pair, single] = report.clusters;
    expect(chained!.size).toBe(3);
    expect(chained!.minPairwiseCosine).toBeCloseTo(0, 10);
    expect(chained!.meanPairwiseCosine).toBeCloseTo((0.6 + 0.8 + 0) / 3, 10);
    expect(chained!.medoidToFarthestCosine).toBeCloseTo(0.6, 10); // b is the medoid; its farthest member is a
    expect(pair).toMatchObject({ size: 2, minPairwiseCosine: 1, meanPairwiseCosine: 1, medoidToFarthestCosine: 1 });
    expect(single).toMatchObject({ size: 1, minPairwiseCosine: null, meanPairwiseCosine: null, medoidToFarthestCosine: null });
    expect(report).toMatchObject({ maxClusterSize: 3, clustersBelowTau: 1, turnsConsolidated: 5, chainedClusters: 1 });
  });
  it("treats a member without an embedding as cosine 0 to every other member", () => {
    const report = mgmt.consolidationChainingReport([["a", "missing"]], vectors, 0.86);
    expect(report.clusters[0]!.minPairwiseCosine).toBe(0);
    expect(report.clustersBelowTau).toBe(1);
  });
});

describe("options read as own data only: anything else is today's output", () => {
  const base = () => projection(chain());
  const offs: ReadonlyArray<readonly [string, () => object]> = [
    ["absent", () => ({})], ["single", () => ({ linkage: "single", summaryContent: "first" })],
    ["undefined", () => ({ linkage: undefined, summaryContent: undefined })],
    ["junk strings", () => ({ linkage: "Complete", summaryContent: "Medoid" })], ["junk numbers", () => ({ linkage: 1, summaryContent: 2 })],
    ["junk objects", () => ({ linkage: { mode: "complete" }, summaryContent: ["medoid"] })],
    ["inherited", () => Object.create({ linkage: "complete", summaryContent: "medoid" }) as object]
  ];
  for (const [name, make] of offs) {
    it(`${name} matches the output without the options`, () => { expect(projection(chain(), make())).toEqual(base()); });
  }
  it("an accessor is never invoked and means the default", () => {
    const getter = vi.fn(() => "complete");
    const options = Object.defineProperties({}, { linkage: { enumerable: true, get: getter }, summaryContent: { enumerable: true, get: getter } });
    expect(projection(chain(), options)).toEqual(base());
    expect(getter).not.toHaveBeenCalled();
  });
});

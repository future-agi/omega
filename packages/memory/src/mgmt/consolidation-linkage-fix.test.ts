/**
 * Follow-ups to the opt-in clustering options: the semantic cycle reads its options as own data (no getter runs), complete
 * linkage holds between member events whatever the content key, a medoid tie goes to the earliest member, and the chaining
 * report counts byte-identical members without embeddings as the same point. Default output stays as it was.
 */

import { describe, expect, it, vi } from "vitest";

import { createMemoryScopeRef, type OmegaMemoryScopeRef } from "../contracts.js";
import type { MemoryEmbedder } from "../embedding.js";
import { createMemoryEventLog, type MemoryEventLog } from "../event-log/index.js";
import { consolidationChainingReport, runConsolidationCycle, runSemanticConsolidationCycle, type DeterministicConsolidationOptions } from "./index.js";

const scope: OmegaMemoryScopeRef = createMemoryScopeRef({ id: "scope-agent-a1", scope: "agent", orgId: "acme", agentId: "a1" });
const producer = { id: "worker-1", source: "learning" as const, agentId: "a1" };
const clock = () => "2026-01-01T00:00:00.000Z";
const at = (degrees: number): number[] => [Math.cos((degrees * Math.PI) / 180), Math.sin((degrees * Math.PI) / 180)];

function fixture(items: ReadonlyArray<readonly [text: string, vector: number[]]>) {
  const log: MemoryEventLog = createMemoryEventLog({ now: clock });
  const ids: string[] = [];
  const embeddings = new Map<string, number[]>();
  const byText = new Map<string, number[]>();
  for (const [text, vector] of items) {
    const id = log.append({ kind: "observe", scope, producer, recordedAt: clock(), content: { text } }).id;
    ids.push(id); embeddings.set(id, vector); byText.set(text, vector);
  }
  const embedder: MemoryEmbedder = { embed: (text) => byText.get(text) ?? [] };
  return { log, ids, embeddings, embedder };
}
type Run = ReturnType<typeof fixture>;

function shape(run: Run, report: { consolidatedCandidates: ReadonlyArray<{ eventId: string; consolidatedFrom: readonly string[] }> }) {
  const events = run.log.list();
  return report.consolidatedCandidates.map((candidate) => ({
    from: candidate.consolidatedFrom.map((id) => run.ids.indexOf(id)), text: events.find((event) => event.id === candidate.eventId)?.content?.text
  }));
}
const sync = (run: Run, extra: object = {}) =>
  shape(run, runConsolidationCycle(run.log, { scope, now: clock, eventEmbeddings: run.embeddings, ...extra } as DeterministicConsolidationOptions));
const chain = () => fixture([["A says x", at(0)], ["B says x too", at(30)], ["C says x again", at(-30)]]);

describe("the semantic cycle reads its options as own data", () => {
  it("never runs an accessor linkage or summaryContent, and uses the defaults", async () => {
    const getter = vi.fn(() => "complete");
    const run = chain();
    const options = Object.defineProperties({}, {
      scope: { value: scope, enumerable: true }, now: { value: clock, enumerable: true }, embedder: { value: run.embedder, enumerable: true },
      linkage: { enumerable: true, get: getter }, summaryContent: { enumerable: true, get: getter }
    });
    const report = await runSemanticConsolidationCycle(run.log, options);
    expect(getter).not.toHaveBeenCalled();
    expect(shape(run, report)).toEqual([{ from: [0, 1, 2], text: "A says x" }]);
  });

  it("still honours an own data linkage and summaryContent", async () => {
    const run = chain();
    const report = await runSemanticConsolidationCycle(run.log, { scope, now: clock, embedder: run.embedder, linkage: "complete" });
    expect(shape(run, report)).toEqual([{ from: [0, 1], text: "A says x" }]);
  });
});

describe("complete linkage holds between member events, whatever the content key", () => {
  it("a group joins a cluster only when each of its events clears the threshold against each event of the cluster", () => {
    // Key = first letter: a1 and a2 share a group; b1 is near a1 (5 degrees) but far from a2 (75 degrees).
    const run = fixture([["a1", at(0)], ["a2", at(80)], ["b1", at(5)]]);
    expect(sync(run, { linkage: "complete", contentKeyOf: (event: { content?: { text?: string } }) => event.content?.text?.[0] ?? "" }))
      .toEqual([{ from: [0, 1], text: "a1" }]);
  });

  it("keeps a group whose events all clear the threshold", () => {
    const run = fixture([["a1", at(0)], ["a2", at(10)], ["b1", at(5)]]);
    expect(sync(run, { linkage: "complete", contentKeyOf: (event: { content?: { text?: string } }) => event.content?.text?.[0] ?? "" }))
      .toEqual([{ from: [0, 1, 2], text: "a1" }]);
  });
});

describe("a medoid tie goes to the earliest member", () => {
  it("three points 120 degrees apart tie exactly, and the first is the summary", () => {
    const run = fixture([["M1", at(0)], ["M2", at(120)], ["M3", at(240)]]);
    expect(sync(run, { summaryContent: "medoid", similarityThreshold: -1 })).toEqual([{ from: [0, 1, 2], text: "M1" }]);
  });
});

describe("the chaining report and byte-identical members without embeddings", () => {
  const member = (id: string, text: string) => ({ id, content: { text } });
  it("counts identical content as cosine 1 when an embedding is missing", () => {
    const report = consolidationChainingReport([{ members: [member("x", "same"), member("y", "same")] }], new Map(), 0.86);
    expect(report.clusters[0]).toMatchObject({ size: 2, minPairwiseCosine: 1, meanPairwiseCosine: 1 });
    expect(report.clustersBelowTau).toBe(0);
  });
  it("counts different content without embeddings as cosine 0, and uses real embeddings when both exist", () => {
    const missing = consolidationChainingReport([{ members: [member("x", "one"), member("y", "two")] }], new Map(), 0.86);
    expect(missing.clusters[0]!.minPairwiseCosine).toBe(0);
    const present = consolidationChainingReport([{ members: [member("x", "same"), member("y", "same")] }], new Map([["x", [1, 0]], ["y", [0, 1]]]), 0.86);
    expect(present.clusters[0]!.minPairwiseCosine).toBeCloseTo(0, 10);
  });
});

describe("default output is as it was", () => {
  it("clusters, summaries and the report match the recorded output", () => {
    expect(sync(chain())).toEqual([{ from: [0, 1, 2], text: "A says x" }]);
    expect(sync(chain(), { linkage: "complete" })).toEqual([{ from: [0, 1], text: "A says x" }]);
    expect(sync(fixture([["M1", at(0)], ["M2", at(25)], ["M3", at(26)]]), { summaryContent: "medoid" })).toEqual([{ from: [0, 1, 2], text: "M2" }]);
    expect(sync(fixture([["A", at(0)], ["B", at(26)], ["C", at(-30)], ["D", at(-31)]]), { linkage: "complete" }))
      .toEqual([{ from: [0, 1], text: "A" }, { from: [2, 3], text: "C" }]);
    const report = consolidationChainingReport([["a", "b"], ["c"]], new Map([["a", [1, 0]], ["b", [0.6, 0.8]]]), 0.86);
    expect(report).toMatchObject({ maxClusterSize: 2, clustersBelowTau: 1, turnsConsolidated: 2, chainedClusters: 0 });
    expect(report.clusters[0]!.minPairwiseCosine).toBeCloseTo(0.6, 10);
  });
});

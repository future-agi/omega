/**
 * Follow-ups to the clustering options (lens #6335): complete linkage never merges a group whose own events are spread
 * below the threshold, the semantic cycle hands its options on as the earlier code did (an own accessor scope, now or
 * similarityThreshold is honoured and a Proxy sees the same traps), a medoid near-tie above the epsilon picks the true
 * maximum, and the chaining report compares identical content whatever its key order. Default output stays as recorded.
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
const firstLetter = (event: { content?: { text?: string } }) => event.content?.text?.[0] ?? "";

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

describe("complete linkage never merges a group whose own events are spread below the threshold", () => {
  const complete = { linkage: "complete", similarityThreshold: 0.7, contentKeyOf: firstLetter };

  it("a later group B near every event of a spread group A does not join A", () => {
    // a1 and a2 share a key and sit 80 degrees apart; b1 is 40 degrees from each (cosine 0.77, above 0.7).
    const run = fixture([["a1", at(0)], ["a2", at(80)], ["b1", at(40)]]);
    expect(sync(run, complete)).toEqual([{ from: [0, 1], text: "a1" }]);
  });

  it("a spread group A does not join an earlier group B either", () => {
    const run = fixture([["b1", at(40)], ["a1", at(0)], ["a2", at(80)]]);
    expect(sync(run, complete)).toEqual([{ from: [1, 2], text: "a1" }]);
  });

  it("a coherent group still joins a coherent group", () => {
    const run = fixture([["a1", at(0)], ["a2", at(10)], ["b1", at(5)]]);
    expect(sync(run, complete)).toEqual([{ from: [0, 1, 2], text: "a1" }]);
  });

  it("single linkage is as before for a spread group", () => {
    const run = fixture([["a1", at(0)], ["a2", at(80)], ["b1", at(40)]]);
    expect(sync(run, { similarityThreshold: 0.7, contentKeyOf: firstLetter })).toEqual([{ from: [0, 1, 2], text: "a1" }]);
  });
});

describe("the semantic cycle hands its options on as the earlier code did", () => {
  it("honours an own accessor scope, now and similarityThreshold", async () => {
    const run = chain();
    const options = Object.defineProperties({}, {
      embedder: { value: run.embedder, enumerable: true },
      scope: { enumerable: true, get: () => scope }, now: { enumerable: true, get: () => clock },
      similarityThreshold: { enumerable: true, get: () => 0.99 }
    });
    const report = await runSemanticConsolidationCycle(run.log, options as never);
    expect(shape(run, report)).toEqual([]);
  });

  it("still never runs an accessor linkage or summaryContent", async () => {
    const getter = vi.fn(() => "complete");
    const run = chain();
    const options = Object.defineProperties({}, {
      scope: { value: scope, enumerable: true }, now: { value: clock, enumerable: true }, embedder: { value: run.embedder, enumerable: true },
      linkage: { enumerable: true, get: getter }, summaryContent: { enumerable: true, get: getter }
    });
    await runSemanticConsolidationCycle(run.log, options);
    expect(getter).not.toHaveBeenCalled();
  });

  it("runs the same Proxy traps as before", async () => {
    const run = chain();
    const traps: string[] = [];
    const watch = (name: string) => (...args: unknown[]) => { traps.push(`${name}${typeof args[1] === "string" ? `:${args[1]}` : ""}`); return (Reflect as never as Record<string, (...a: unknown[]) => unknown>)[name]!(...args); };
    const proxy = new Proxy({ scope, now: clock, embedder: run.embedder }, {
      ownKeys: watch("ownKeys"), getOwnPropertyDescriptor: watch("getOwnPropertyDescriptor"), get: watch("get"), getPrototypeOf: watch("getPrototypeOf"), has: watch("has")
    });
    await runSemanticConsolidationCycle(run.log, proxy);
    expect(traps).toEqual(PROXY_TRAPS_AT_BASE);
  });
});

describe("a medoid near-tie above the epsilon picks the true maximum", () => {
  it("members 120 degrees apart with the third nudged by a millionth of a degree: the second has the highest mean", () => {
    const run = fixture([["M1", at(0)], ["M2", at(120)], ["M3", at(240 - 1e-6)]]);
    expect(sync(run, { summaryContent: "medoid", similarityThreshold: -1 })).toEqual([{ from: [0, 1, 2], text: "M2" }]);
  });
});

describe("the chaining report compares identical content whatever its key order", () => {
  const member = (id: string, data: object) => ({ id, content: { text: "same", data } });
  it("counts the same data in a different key order as cosine 1 when an embedding is missing", () => {
    const report = consolidationChainingReport([{ members: [member("x", { a: 1, b: { c: 2, d: 3 } }), member("y", { b: { d: 3, c: 2 }, a: 1 })] }], new Map(), 0.86);
    expect(report.clusters[0]).toMatchObject({ size: 2, minPairwiseCosine: 1 });
  });
  it("still counts different data as cosine 0", () => {
    const report = consolidationChainingReport([{ members: [member("x", { a: 1 }), member("y", { a: 2 })] }], new Map(), 0.86);
    expect(report.clusters[0]!.minPairwiseCosine).toBe(0);
  });
});

describe("default output is as it was", () => {
  it("clusters and summaries match the recorded output", () => {
    expect(sync(chain())).toEqual([{ from: [0, 1, 2], text: "A says x" }]);
    expect(sync(chain(), { linkage: "complete" })).toEqual([{ from: [0, 1], text: "A says x" }]);
    expect(sync(fixture([["M1", at(0)], ["M2", at(25)], ["M3", at(26)]]), { summaryContent: "medoid" })).toEqual([{ from: [0, 1, 2], text: "M2" }]);
    expect(sync(fixture([["A", at(0)], ["B", at(26)], ["C", at(-30)], ["D", at(-31)]]), { linkage: "complete" }))
      .toEqual([{ from: [0, 1], text: "A" }, { from: [2, 3], text: "C" }]);
  });
});

// The traps the cycle ran at 15c906bb (a spread of the options object).
const PROXY_TRAPS_AT_BASE: string[] = ["get:embedder","getOwnPropertyDescriptor:scope","getOwnPropertyDescriptor:scope","get:scope","get:scope","get:scope","ownKeys","getOwnPropertyDescriptor:scope","get:scope","getOwnPropertyDescriptor:now","get:now","getOwnPropertyDescriptor:embedder","get:embedder"];

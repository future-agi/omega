// Parallel edges as a property (lane S2-GRAPH-B): the round-4 verifier's population of graphs core accepts (every step
// reachable from the input and reaching the output, edge ids unique, no undeclared cycle) where a step often has one to
// three edges to the same later step and edges skip rows. With that seed, 120 of 800 such graphs made the layout throw at
// 36af3c0bf, and Studio's page went blank. Here every one lays out, as declared and with taller measured cards, with no
// overlap of any kind (loop-layout-checks.ts, no allowance), the same on every layout. PARALLEL_TRIALS raises the count.

import { describe, expect, it } from "vitest";
import type { StudioGraphEdge, StudioGraphNode } from "@omega/studio-protocol/client";
import { layoutGraph } from "./layout.js";
import { expectCleanLoops, type Doc } from "./loop-layout-checks.js";
import { gedge, gnode, graphDoc } from "./map-test-runs.js";

type Spec = { nodes: string[]; edges: Array<[string, string, string, StudioGraphEdge["kind"], string | null]> };
const LABELS = ["ok", "route = refund", "retry", "fix the input", "needs work", "tone = ok", "found = no", "WWWWWWWWWWWW", "status = open", "approved"];

/** The verifier's generator (search-throw.mts, SEED=7): 4 to 12 steps, edges only to later steps, 1 to 3 edges per chosen pair. */
function* population(seed: number, count: number): Generator<Spec> {
  const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;
  const label = (): [StudioGraphEdge["kind"], string | null] => {
    const roll = random();
    return roll < 0.5 ? ["conditional", pick(LABELS)] : roll < 0.65 ? ["fallback", pick(LABELS)] : roll < 0.75 ? ["fallback", null] : [null, null];
  };
  for (let trial = 0; trial < count; trial += 1) {
    const size = 4 + Math.floor(random() * 9);
    const nodes = Array.from({ length: size }, (_, index) => `n${index}`);
    const edges: Spec["edges"] = [];
    let next = 0;
    for (let index = 1; index < size; index += 1) edges.push([`e${next++}`, `n${Math.floor(random() * index)}`, `n${index}`, ...label()]);
    for (let index = 0; index < size - 1; index += 1) {
      if (!edges.some((edge) => edge[1] === `n${index}`)) edges.push([`e${next++}`, `n${index}`, `n${index + 1 + Math.floor(random() * (size - index - 1))}`, ...label()]);
    }
    for (let index = 0; index < size - 1; index += 1) {
      if (random() >= 0.35) continue;
      const target = index + 1 + Math.floor(random() * (size - index - 1));
      const times = 1 + Math.floor(random() * 3);
      for (let again = 0; again < times; again += 1) edges.push([`e${next++}`, `n${index}`, `n${target}`, ...label()]);
    }
    yield { nodes, edges };
  }
}

/** Core accepts it: every step reachable from the first and reaching the last (edges only go to later steps). */
function valid(spec: Spec): boolean {
  const reach = (from: string, step: (id: string) => string[]) => {
    const seen = new Set([from]);
    const queue = [from];
    while (queue.length > 0) for (const id of step(queue.pop()!)) if (!seen.has(id)) { seen.add(id); queue.push(id); }
    return seen;
  };
  const down = reach(spec.nodes[0]!, (id) => spec.edges.filter((edge) => edge[1] === id).map((edge) => edge[2]));
  const up = reach(spec.nodes.at(-1)!, (id) => spec.edges.filter((edge) => edge[2] === id).map((edge) => edge[1]));
  return spec.nodes.every((id) => down.has(id) && up.has(id));
}

const build = (spec: Spec): Doc => graphDoc(
  spec.nodes.map((id, index) => gnode(id, (index === 0 ? "input" : index === spec.nodes.length - 1 ? "output" : "tool") as StudioGraphNode["kind"], { label: id })),
  spec.edges.map(([id, source, target, kind, label]) => gedge(source, target, { id, kind, label }))
);

const breathe = (trial: number) => trial % 25 === 0 ? new Promise<void>((resolve) => setImmediate(resolve)) : undefined;
const trials = Number(process.env.PARALLEL_TRIALS ?? 1100);

describe("the map on graphs core accepts with parallel edges and edges that skip rows", () => {
  it(`lays out every one of at least 800 such graphs with no throw and no overlap, the same on every layout`, async () => {
    let checked = 0;
    let triple = 0;
    let skipping = 0;
    const thrown: string[] = [];
    let trial = 0;
    // Taller cards come from a second generator, so the graphs are exactly the verifier's.
    let heightSeed = 20261023;
    const random = () => { heightSeed = (heightSeed * 1103515245 + 12345) % 2147483648; return heightSeed / 2147483648; };
    for (const spec of population(7, trials)) {
      await breathe(trial++);
      if (!valid(spec)) continue;
      checked += 1;
      const pairs = new Map<string, number>();
      for (const edge of spec.edges) pairs.set(`${edge[1]}>${edge[2]}`, (pairs.get(`${edge[1]}>${edge[2]}`) ?? 0) + 1);
      if ([...pairs.values()].some((count) => count >= 3)) triple += 1;
      const doc = build(spec);
      let declared;
      try { declared = layoutGraph(doc); } catch (error) { thrown.push(`${(error as Error).message}: ${JSON.stringify(spec)}`); continue; }
      expectCleanLoops(doc, declared);
      // A row-skipping edge: one whose ends are more than one row apart once laid out.
      const rows = [...new Set(declared.nodes.map((node) => node.y))].sort((a, b) => a - b);
      const row = (id: string) => rows.indexOf(declared.nodes.find((node) => node.id === id)!.y);
      if (doc.edges.some((edge) => row(edge.target) - row(edge.source) > 1)) skipping += 1;
      const heights = new Map(spec.nodes.filter(() => random() < 0.4).map((id) => [id, [76, 92, 96, 112, 128][Math.floor(random() * 5)]!]));
      const tall = layoutGraph(doc, { heights });
      expectCleanLoops(doc, tall);
      expect(layoutGraph(JSON.parse(JSON.stringify(doc)) as Doc, { heights }), "the same on every layout").toEqual(tall);
    }
    expect(thrown.length, `graphs the layout threw on, of ${checked} (the first: ${thrown[0] ?? "none"})`).toBe(0);
    expect(checked, "graphs core accepts, laid out").toBeGreaterThanOrEqual(Math.min(800, trials));
    expect(triple, "graphs with three edges between one pair").toBeGreaterThan(checked / 10);
    expect(skipping, "graphs with an edge that skips a row").toBeGreaterThan(checked / 2);
  }, 120_000 + trials * 300);
});

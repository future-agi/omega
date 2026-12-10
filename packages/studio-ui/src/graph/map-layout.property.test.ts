// The map's layout as a property (lane S2-GRAPH, fix round 3): on generated graphs of 2 to 30 steps where a step often
// has several conditional edges out of it, every check in loop-layout-checks.ts holds with no allowance: no two pills
// meet, no pill is on a card, no card is on a card, no line runs through a card, no forward line runs under another
// edge's pill, no loop runs along any line or under any pill but its own, and two forward edges share a line only where
// they leave or enter one step together. The graphs mix what people draw: router fan-outs, edges that skip rows,
// conditions of every length and script (CJK, capitals, an emoji, long words cut to the map's 24 characters), declared
// loops with ceilings, cycles that declare none, self loops, cards made taller as a long error or an Expanded list makes
// them, and an expanded nested graph with its own branches and loop. Since lane S2-GRAPH-B a forward edge often has one
// or two twins between the same pair of steps (labelled or not, in the top graph and in a nested one): core accepts them
// and three between one pair made the layout throw (Studio's page went blank). Since lane STUDIO-S2-POLISH a pair that
// skips a row now and then has five or six edges, four or five of them labelled (a tall stack of pills), with a declared
// loop crossing beside the stack: S2-GRAPH-B's narrow regression drew that loop under the stack's fourth pill. Each
// graph is laid out twice with the same result, and no layout may throw.
// Only the counted cases of loop-layout-checks.ts (a forward line under a loop pill, a loop pill not beside its lane or
// away from its loop) are bounded rather than zero. MAP_TRIALS raises the count (the receipt names the count it ran).

import { describe, expect, it } from "vitest";
import type { StudioGraphEdge, StudioGraphNode } from "@omega/studio-protocol/client";
import { layoutGraph, NODE_HEIGHT } from "./layout.js";
import { add, expectCleanLoops, expectRareCrowding, noPills, type Doc } from "./loop-layout-checks.js";
import { gedge, gnode, graphDoc } from "./map-test-runs.js";

const CONDITIONS = [
  "ok", "route = refund", "route = escalate to a senior agent", "needs facts = yes", "需要修改", "RETRY ON HTTP 5XX", "✅ approved", "tone = ok",
  "found = no", "WWWWWWWWWWWW", "status = open", "policy = denies"
];
const KINDS: ReadonlyArray<StudioGraphNode["kind"]> = ["tool", "agent", "decision", "tool", "approval", "wait"];

type Random = () => number;
const pick = <T>(random: Random, list: readonly T[]): T => list[Math.floor(random() * list.length)]!;

/**
 * A seeded graph of `count` steps (see the file's head); `nested` adds an expanded nested graph with its own edges,
 * `twins` (a second generator, so the graphs are otherwise the ones earlier rounds drew) adds parallel edges, and
 * `stacks` (a third) now and then a tall stack of labelled edges with a declared loop beside it.
 */
function generate(random: Random, count: number, nested: boolean, twins: Random, stacks: Random): { readonly doc: Doc; readonly heights: Map<string, number> } {
  const nodes: StudioGraphNode[] = Array.from({ length: count }, (_, index) => gnode(`n${index}`, index === 0 ? "input" : pick(random, KINDS)));
  const edges: StudioGraphEdge[] = [];
  const has = (id: string) => edges.some((edge) => edge.id === id);
  const condition = (): Partial<StudioGraphEdge> => random() < 0.75
    ? { kind: random() < 0.5 ? "conditional" : "branch", label: random() < 0.85 ? pick(random, CONDITIONS) : `cond = r${Math.floor(random() * 1000)}` } : {};
  // Connected: each step from an earlier one; then several branches out of some steps (a router), then a few more.
  for (let index = 1; index < count; index += 1) edges.push(gedge(`n${Math.floor(random() * index)}`, `n${index}`, condition()));
  for (let index = 0; index < count - 2; index += 1) {
    if (random() > 0.35) continue;
    for (let branch = 0; branch < 2 + Math.floor(random() * 3); branch += 1) {
      const target = index + 1 + Math.floor(random() * (count - index - 1));
      if (!has(`n${index}-n${target}`)) edges.push(gedge(`n${index}`, `n${target}`, condition()));
    }
  }
  for (let extra = 0; extra < count / 3; extra += 1) {
    const a = Math.floor(random() * count);
    const b = Math.floor(random() * count);
    if (a < b && !has(`n${a}-n${b}`)) edges.push(gedge(`n${a}`, `n${b}`, condition()));
  }
  // Back edges: declared loops with a ceiling, cycles that declare none (some labelled), now and then a self loop.
  for (let back = 0; back < 1 + Math.floor(random() * 4); back += 1) {
    const a = Math.floor(random() * count);
    const b = Math.floor(random() * (a + 1));
    if (has(`n${a}-n${b}`)) continue;
    const roll = random();
    edges.push(gedge(`n${a}`, `n${b}`, roll < 0.55 ? { label: pick(random, ["needs work", "try again", "需要修改", "not ready"]), loop: { until: { path: "output.ok", equals: true }, maxPasses: 2 + Math.floor(random() * 9) } }
      : roll < 0.8 ? { kind: "conditional", label: pick(random, ["go back", "retry"]) } : {}));
  }
  if (nested && count >= 3) {
    // One step becomes an expanded nested graph of 2 to 5 steps with branches and a loop inside it.
    const host = `n${1 + Math.floor(random() * (count - 2))}`;
    const size = 2 + Math.floor(random() * 4);
    const inner = Array.from({ length: size }, (_, index) => `${host}:c${index}`);
    const at = nodes.findIndex((node) => node.id === host);
    nodes[at] = gnode(host, "workflow", { subgraph: { workflowId: host, name: host, mode: "workflow", expanded: true, nodeCount: size, edgeCount: size, totalNodeCount: size, entryNodeIds: [inner[0]!], outputNodeId: null } });
    for (const id of inner) nodes.push(gnode(id, pick(random, KINDS), { parentId: host, depth: 1 }));
    const child = (source: string, target: string, extra: Partial<StudioGraphEdge>) => gedge(source, target, { id: `${source}-${target}`, parentId: host, ...extra });
    for (let index = 1; index < size; index += 1) edges.push(child(inner[Math.floor(random() * index)]!, inner[index]!, condition()));
    if (size >= 3 && random() < 0.7) edges.push(child(inner[size - 1]!, inner[1]!, { label: "again", loop: { until: { path: "output.ok", equals: true }, maxPasses: 3 } }));
  }
  // Parallel edges: one or two more forward edges between a pair already joined (a third of the pairs), each with its own
  // id, labelled or not, as core accepts them.
  const order = (id: string) => Number(id.includes(":c") ? id.split(":c")[1] : id.slice(1));
  for (const edge of [...edges]) {
    if (edge.loop !== undefined || order(edge.source) >= order(edge.target) || twins() > 0.33) continue;
    for (let twin = 1; twin <= 1 + Math.floor(twins() * 2); twin += 1) {
      const label = twins() < 0.6 ? pick(twins, CONDITIONS) : null;
      edges.push({ ...edge, id: `${edge.id}#${twin}`, localId: `${edge.localId}#${twin}`, kind: label === null ? null : "conditional", label });
    }
  }
  // A tall stack: a top-level pair that skips a row gets four or five more edges, each labelled, and a declared loop
  // crosses beside the stack, between the pair's rows (back to the pair's source when only one row is between).
  if (stacks() < 0.3) {
    // A pair with no twins of its own, so the stack is exactly five or six edges.
    const pair = edges.find((edge) => edge.parentId === null && edge.loop === undefined && !edge.id.includes("#") && order(edge.target) - order(edge.source) >= 2
      && !edges.some((other) => other.id.startsWith(`${edge.id}#`)));
    if (pair !== undefined) {
      for (let more = 1; more <= 4 + Math.floor(stacks() * 2); more += 1) {
        edges.push({ ...pair, id: `${pair.id}#s${more}`, localId: `${pair.localId}#s${more}`, kind: "conditional", label: pick(stacks, CONDITIONS) });
      }
      const from = order(pair.target) - 1;
      const to = from - 1 > order(pair.source) ? order(pair.source) + 1 : order(pair.source);
      if (!has(`n${from}-n${to}`)) edges.push(gedge(`n${from}`, `n${to}`, { label: pick(stacks, ["needs work", "try again", "需要修改"]), loop: { until: { path: "output.ok", equals: true }, maxPasses: 3 } }));
    }
  }
  // Taller cards: a long error (two lines and Show all, or opened), an Expanded list of runs.
  const heights = new Map(nodes.filter((node) => node.subgraph === null && random() < 0.2).map((node) => [node.id, NODE_HEIGHT + 4 * Math.floor(random() * 37)]));
  return { doc: graphDoc(nodes, edges), heights };
}

const breathe = (trial: number) => trial % 20 === 0 ? new Promise<void>((resolve) => setImmediate(resolve)) : undefined;
const trials = Number(process.env.MAP_TRIALS ?? 800);

describe("the map's layout on generated graphs of 2 to 30 steps", () => {
  it(`holds every check on ${trials} graphs, parallel edges included, as declared and with taller cards, the same on every layout`, async () => {
    const total = noPills();
    let seed = 20261023;
    const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    let twinSeed = 7;
    const twins = () => { twinSeed = (twinSeed * 1103515245 + 12345) % 2147483648; return twinSeed / 2147483648; };
    let stackSeed = 11;
    const stacks = () => { stackSeed = (stackSeed * 1103515245 + 12345) % 2147483648; return stackSeed / 2147483648; };
    let parallel = 0;
    let triple = 0;
    let stacked = 0;
    let largest = 0;
    let nestedCount = 0;
    for (let trial = 0; trial < trials; trial += 1) {
      await breathe(trial);
      const count = 2 + Math.floor(random() * 29);
      const nested = random() < 0.25;
      const { doc, heights } = generate(random, count, nested, twins, stacks);
      const pairs = new Map<string, number>();
      for (const edge of doc.edges) pairs.set(`${edge.source}>${edge.target}`, (pairs.get(`${edge.source}>${edge.target}`) ?? 0) + 1);
      if ([...pairs.values()].some((many) => many >= 2)) parallel += 1;
      if ([...pairs.values()].some((many) => many >= 3)) triple += 1;
      if (doc.edges.some((edge) => edge.id.endsWith("#s4"))) stacked += 1;
      largest = Math.max(largest, count);
      if (nested && count >= 3) nestedCount += 1;
      const declared = layoutGraph(doc);
      add(total, expectCleanLoops(doc, declared, true));
      const tall = layoutGraph(doc, { heights });
      add(total, expectCleanLoops(doc, tall, true));
      expect(layoutGraph(JSON.parse(JSON.stringify(doc)) as Doc, { heights }), "the same on every layout").toEqual(tall);
    }
    expect(largest, "graphs up to 30 steps were drawn").toBeGreaterThanOrEqual(Math.min(30, 2 + Math.floor(trials / 10)));
    expect(nestedCount, "some had an expanded nested graph").toBeGreaterThan(0);
    expect(parallel, "most had two edges between one pair").toBeGreaterThan(trials / 2);
    expect(triple, "many had three").toBeGreaterThan(trials / 5);
    expect(stacked, "some had a stack of five or more with a loop beside it").toBeGreaterThan(trials / 10);
    // Graphs this crowded send more loops round the rows, whose pills more often sit on their own line: 95 in 100 beside the lane.
    expectRareCrowding(total, 0.95);
  }, 60_000 + trials * 400);
});

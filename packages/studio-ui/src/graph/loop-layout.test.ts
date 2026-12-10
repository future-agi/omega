// Loops on the map's layout (STUDIO-10X §6.5, lane S2-GRAPH): a back edge never changes a card's rank (the graph is
// ranked by its forward edges, so the step a loop returns to stays above the one that sends it back), it is routed
// beside the cards and crosses none of them, two loops never share a lane or a line, a self loop is a hook on its card's
// side, a cycle that declares no loop (a LangGraph agent ⇄ tools) is found by the walk and drawn the same way, and
// positions are the same on every layout of the same graph. Every pill on the map, a loop's or a forward edge's
// condition, is on no card, under no loop's line but its own and on no other pill; a loop's pill is with its own loop
// and, on a hand-made graph, beside its lane with no forward edge's line under it; a forward pill is on its own edge,
// which runs across only between rows (loop-layout-checks.ts; the LangGraph-shaped graphs are in pills.test.ts, the
// verifiers' in hand-shapes.test.ts, generated graphs of 2 to 30 steps in map-layout.property.test.ts). Seeded
// property tests check all of it on 300 random graphs and 600 adversarial ones, most forward edges carrying a condition
// as a router's do (LOOP_TRIALS=5000 for the longer soak, 5000 and 10002 graphs; the time limit grows with the count, so
// the plain command `LOOP_TRIALS=5000 npx vitest run src/graph/loop-layout.test.ts` needs no --testTimeout).

import { describe, expect, it } from "vitest";
import type { StudioGraphDocument, StudioGraphEdge, StudioGraphNode } from "@omega/studio-protocol/client";
import { loopFacts, nodeLoops } from "./back-edges.js";
import { layoutGraph, NODE_HEIGHT } from "./layout.js";
import { add, boxes, expectCleanLoops, expectRareCrowding, noPills, pillOf } from "./loop-layout-checks.js";
import { edgeText } from "./model.js";
import { gedge, gnode, graphDoc } from "./map-test-runs.js";
import { DRAFT_REVIEW, LOOP_EDGE } from "./loop-test-runs.js";

describe("the map's loops: layout", () => {
  it("Draft and review: the loop edge is the only back edge; its body is write, review, verdict; ceiling 3", () => {
    const facts = loopFacts(DRAFT_REVIEW);
    expect([...facts.back]).toEqual([LOOP_EDGE]);
    expect(facts.bodies.get(LOOP_EDGE)).toEqual(["write", "review", "verdict"]);
    expect(nodeLoops(DRAFT_REVIEW, facts).get("review")).toEqual({ edgeId: LOOP_EDGE, maxPasses: 3 });
    expect(nodeLoops(DRAFT_REVIEW, facts).has("approved")).toBe(false);
  });

  it("ranks the graph by its forward edges: the loop moves no card, and the step it returns to stays above", () => {
    const withLoop = layoutGraph(DRAFT_REVIEW);
    const withoutLoop = layoutGraph({ ...DRAFT_REVIEW, edges: DRAFT_REVIEW.edges.filter((edge) => edge.id !== LOOP_EDGE) });
    expect(withLoop.nodes).toEqual(withoutLoop.nodes);
    const y = (id: string) => withLoop.nodes.find((node) => node.id === id)!.y;
    expect([y("brief"), y("write"), y("review"), y("verdict"), y("approved")]).toEqual([...[y("brief"), y("write"), y("review"), y("verdict"), y("approved")]].sort((a, b) => a - b));
    expect(y("publish")).toBe(y("editor"));
    expectCleanLoops(DRAFT_REVIEW, withLoop);
  });

  it("routes the loop on the right of the chain, from the verdict's side up to the writer's side, its pill beside the lane", () => {
    const layout = layoutGraph(DRAFT_REVIEW);
    const route = layout.routes.get(LOOP_EDGE)!;
    const cards = boxes(layout);
    const verdict = cards.get("verdict")!;
    const write = cards.get("write")!;
    expect(route.kind).toBe("side");
    expect(route.side).toBe("right");
    expect(route.points[0]).toMatchObject({ x: verdict.x + verdict.width });
    expect(route.points.at(-1)).toMatchObject({ x: write.x + write.width });
    const lane = route.points[1]!.x;
    for (const id of ["write", "review", "verdict"]) expect(lane).toBeGreaterThan(cards.get(id)!.x + cards.get(id)!.width);
    expect(route.label!.align).toBe("start");
    expect(route.label!.x).toBeGreaterThan(lane);
    // The map's fit holds the lane and the pill.
    expect(layout.extent.x + layout.extent.width).toBeGreaterThan(route.label!.x);
    expect(edgeText(DRAFT_REVIEW.edges.find((edge) => edge.id === LOOP_EDGE)!)).toEqual({ full: "needs work · max 3", short: "needs work · max 3", ceiling: " · max 3" });
  });

  it("is the same on every layout of the same graph (positions never move between turns or runs)", () => {
    const first = layoutGraph(DRAFT_REVIEW);
    for (let i = 0; i < 5; i += 1) {
      const again = layoutGraph(JSON.parse(JSON.stringify(DRAFT_REVIEW)) as StudioGraphDocument);
      expect(again.nodes).toEqual(first.nodes);
      expect([...again.routes.entries()]).toEqual([...first.routes.entries()]);
    }
  });

  it("Expanded grows only the slots asked for; Aggregated (no heights) is the declared graph's own layout", () => {
    const aggregated = layoutGraph(DRAFT_REVIEW);
    const expanded = layoutGraph(DRAFT_REVIEW, { heights: new Map([["write", NODE_HEIGHT + 48], ["review", NODE_HEIGHT + 48]]) });
    expect(expanded.nodes.find((node) => node.id === "write")!.height).toBe(NODE_HEIGHT + 48);
    expect(expanded.nodes.find((node) => node.id === "brief")!.height).toBe(NODE_HEIGHT);
    expect(layoutGraph(DRAFT_REVIEW, { heights: new Map() }).nodes).toEqual(aggregated.nodes);
    expectCleanLoops(DRAFT_REVIEW, expanded);
  });

  it("a LangGraph agent ⇄ tools cycle with no loop declared: the walk finds tools → agent, drawn beside, never through END", () => {
    const doc = graphDoc([gnode("__start__", "input"), gnode("agent", "node"), gnode("tools", "node"), gnode("__end__", "output")], [
      gedge("__start__", "agent"), gedge("agent", "tools", { kind: "conditional", label: "tools" }),
      gedge("agent", "__end__", { kind: "conditional", label: "__end__" }), gedge("tools", "agent")
    ]);
    const facts = loopFacts(doc);
    expect([...facts.back]).toEqual(["tools-agent"]);
    const layout = layoutGraph(doc);
    expectCleanLoops(doc, layout);
    expect(edgeText(doc.edges[1]!)).toEqual({ full: "tools", short: "tools" });
  });

  it("a self loop is a hook on its card's right side", () => {
    const doc = graphDoc([gnode("in", "input"), gnode("poll", "tool"), gnode("out", "output")],
      [gedge("in", "poll"), gedge("poll", "poll", { label: "not ready" }), gedge("poll", "out")]);
    const layout = layoutGraph(doc);
    const route = layout.routes.get("poll-poll")!;
    const poll = boxes(layout).get("poll")!;
    expect(route.kind).toBe("self");
    expect(route.points[0]!.x).toBe(poll.x + poll.width);
    expect(route.points.at(-1)!.x).toBe(poll.x + poll.width);
    expect(route.points[1]!.x).toBeGreaterThan(poll.x + poll.width);
    expectCleanLoops(doc, layout);
  });

  it("a self loop beside a sibling: the card's slot keeps room for its hook and pill, so the pill is on no card", () => {
    // The verifier's graph (round 1, blocking): the pill "not ready · max 5" was two thirds under the Notify card.
    const doc = graphDoc([gnode("in", "input"), gnode("notify", "tool"), gnode("poll", "tool"), gnode("out", "output")], [
      gedge("in", "notify"), gedge("in", "poll"),
      gedge("poll", "poll", { id: "again", label: "not ready", loop: { until: { path: "output.content.ready", equals: true }, maxPasses: 5 } }),
      gedge("poll", "out", { kind: "fallback" }), gedge("notify", "out")
    ]);
    const layout = layoutGraph(doc);
    const cards = boxes(layout);
    const route = layout.routes.get("again")!;
    expect(route.kind).toBe("self");
    const pill = pillOf(route, "not ready · max 5");
    const poll = cards.get("poll")!;
    const notify = cards.get("notify")!;
    expect(poll.y).toBe(notify.y);
    // Whichever side of poll Notify stands, it stands clear of the pill, and the hook's room keeps a full gap.
    if (notify.x > poll.x) expect(notify.x - (pill.x + pill.width)).toBeGreaterThanOrEqual(64);
    else expect(poll.x - (notify.x + notify.width)).toBeGreaterThanOrEqual(64);
    // The chain through the self-looping step stays straight: its card is centred in its wider slot.
    expectCleanLoops(doc, layout);
    const chain = layoutGraph(graphDoc([gnode("in", "input"), gnode("poll", "tool"), gnode("out", "output")],
      [gedge("in", "poll"), gedge("poll", "poll", { label: "not ready", loop: { until: { path: "output.ok", equals: true }, maxPasses: 5 } }), gedge("poll", "out")]));
    expect(new Set(chain.nodes.map((node) => node.x)).size).toBe(1);
  });

  it("a forward edge that skips the self-looping step's row runs beside its hook and pill, never through them", () => {
    // start → out skips two rows; dagre keeps the room on both sides of poll (its hook and pill) free of other lines.
    const doc = graphDoc([gnode("start", "input"), gnode("poll", "tool"), gnode("check", "tool"), gnode("notify", "tool"), gnode("out", "output")], [
      gedge("start", "out"), gedge("start", "poll"), gedge("poll", "check"), gedge("poll", "notify"), gedge("check", "out"),
      gedge("poll", "poll", { id: "again", label: "not ready", loop: { until: { path: "output.content.ready", equals: true }, maxPasses: 5 } })
    ]);
    const layout = layoutGraph(doc);
    const route = layout.routes.get("again")!;
    expect([route.kind, route.side]).toEqual(["self", "right"]);
    const skip = layout.forward.get("start-out")!;
    const hook = route.extent;
    for (let index = 1; index < skip.points.length; index += 1) {
      const [a, b] = [skip.points[index - 1]!, skip.points[index]!];
      const meets = Math.max(a.x, b.x) >= hook.x && Math.min(a.x, b.x) <= hook.x + hook.width && Math.max(a.y, b.y) >= hook.y && Math.min(a.y, b.y) <= hook.y + hook.height;
      expect(meets, "start → out stays clear of the hook and its pill").toBe(false);
    }
    expectCleanLoops(doc, layout);
  });

  it("two loops back to one writer: the outer lane runs beyond the inner loop's pill, and neither pill is on a line", () => {
    // The verifier's graph (round 1): the "fails lint" pill lay across the rework loop's lane.
    const doc = graphDoc([gnode("in", "input"), gnode("write", "tool"), gnode("check", "tool"), gnode("review", "tool"), gnode("out", "output")], [
      gedge("in", "write"), gedge("write", "check"),
      gedge("check", "write", { id: "lint", label: "fails lint", loop: { until: { path: "output.content.ok", equals: true }, maxPasses: 3 } }),
      gedge("check", "review", { kind: "fallback" }),
      gedge("review", "write", { id: "rework", label: "needs work", loop: { until: { path: "output.content.ok", equals: true }, maxPasses: 3 } }),
      gedge("review", "out", { kind: "fallback" })
    ]);
    const layout = layoutGraph(doc);
    const lint = layout.routes.get("lint")!;
    const rework = layout.routes.get("rework")!;
    const lintPill = pillOf(lint, "fails lint · max 3");
    expect(rework.points[1]!.x, "the outer lane runs beyond the inner pill").toBeGreaterThan(lintPill.x + lintPill.width);
    expectCleanLoops(doc, layout);
  });

  it("a loop inside a loop runs outside it; neither shares a lane, and a step two loops return to has two ends", () => {
    const doc = graphDoc([gnode("a", "input"), gnode("b", "agent"), gnode("c", "agent"), gnode("d", "tool"), gnode("e", "output")], [
      gedge("a", "b"), gedge("b", "c"), gedge("c", "d"), gedge("d", "e"),
      gedge("c", "b", { label: "inner", loop: { until: { path: "output.ok", equals: true }, maxPasses: 2 } }),
      gedge("d", "b", { label: "outer", loop: { until: { path: "output.ok", equals: true }, maxPasses: 3 } })
    ]);
    const layout = layoutGraph(doc);
    const inner = layout.routes.get("c-b")!;
    const outer = layout.routes.get("d-b")!;
    expect(outer.points[1]!.x).toBeGreaterThan(inner.points[1]!.x);
    expect(outer.points.at(-1)!.y).not.toBe(inner.points.at(-1)!.y);
    expectCleanLoops(doc, layout);
  });

  it("a loop whose ends have neighbours on both sides goes round the rows, in the gaps, crossing no card", () => {
    // b and c each have a sibling on both sides, so neither side is free: the route runs through the gaps.
    const nodes = ["s", "l1", "b", "r1", "l2", "c", "r2", "t"].map((id) => gnode(id, "tool"));
    const doc = graphDoc(nodes, [
      gedge("s", "l1"), gedge("s", "b"), gedge("s", "r1"), gedge("l1", "l2"), gedge("b", "c"), gedge("r1", "r2"),
      gedge("l2", "t"), gedge("c", "t"), gedge("r2", "t"),
      gedge("c", "b", { label: "again", loop: { until: { path: "output.done", truthy: true }, maxPasses: 4 } })
    ]);
    const layout = layoutGraph(doc);
    expect(layout.routes.get("c-b")!.kind).toBe("around");
    expectCleanLoops(doc, layout);
  });

  it("a loop inside an expanded nested graph is routed in the map's own coordinates, inside its group", () => {
    const child = (id: string, kind: StudioGraphNode["kind"]) => gnode(`team:${id}`, kind, { localId: id, parentId: "team", depth: 1 });
    const inner = (source: string, target: string, extra: Partial<StudioGraphEdge> = {}) =>
      gedge(`team:${source}`, `team:${target}`, { id: `team:${source}-${target}`, localId: `${source}-${target}`, parentId: "team", ...extra });
    const doc = graphDoc([
      gnode("in", "input"),
      gnode("team", "workflow", { subgraph: { workflowId: "t", name: "Team", mode: "workflow", expanded: true, nodeCount: 3, edgeCount: 3, totalNodeCount: 3, entryNodeIds: ["team:start"], outputNodeId: "team:done" } }),
      child("start", "input"), child("work", "agent"), child("done", "output"), gnode("out", "output")
    ], [
      gedge("in", "team"), gedge("team", "out"), inner("start", "work"), inner("work", "done"),
      inner("work", "work", { label: "retry", loop: { until: { path: "output.ok", equals: true }, maxPasses: 2 } })
    ]);
    const layout = layoutGraph(doc);
    const route = layout.routes.get("team:work-work")!;
    const group = boxes(layout).get("team")!;
    for (const point of route.points) {
      expect(point.x).toBeGreaterThan(group.x);
      expect(point.x).toBeLessThan(group.x + group.width);
      expect(point.y).toBeGreaterThan(group.y);
      expect(point.y).toBeLessThan(group.y + group.height);
    }
    expectCleanLoops(doc, layout);
  });

  // LOOP_TRIALS raises the count for a longer soak (the receipt names the count it ran); the time limit grows with it,
  // and the loops hand the event loop back every 25 graphs, so the test worker keeps answering vitest on a slow machine
  // (a 92 s soak that never did failed with "Timeout calling onTaskUpdate" though every test passed).
  const breathe = (trial: number) => trial % 25 === 0 ? new Promise<void>((resolve) => setImmediate(resolve)) : undefined;
  // Seven forward edges in ten carry a condition, as a router's branches do ("route = r42"), so pills meet pills.
  const routed = (random: () => number): Partial<StudioGraphEdge> =>
    random() < 0.7 ? { kind: "conditional", label: `route = r${Math.floor(random() * 100)}` } : {};
  const trials = Number(process.env.LOOP_TRIALS ?? 300);
  it(`holds on ${trials} seeded random graphs with loops: no route crosses a card, no two share a line, ranks follow forward edges, every pill is clear`, async () => {
    const total = noPills();
    let seed = 20261022;
    const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    for (let trial = 0; trial < trials; trial += 1) {
      await breathe(trial);
      const count = 3 + Math.floor(random() * 8);
      const nodes = Array.from({ length: count }, (_, index) => gnode(`n${index}`, index === 0 ? "input" : "tool"));
      const edges: StudioGraphEdge[] = [];
      // A forward edge from each node to a later one keeps the graph connected; a few more branch. Most carry a condition.
      for (let index = 1; index < count; index += 1) edges.push(gedge(`n${Math.floor(random() * index)}`, `n${index}`, routed(random)));
      for (let extra = 0; extra < count / 2; extra += 1) {
        const a = Math.floor(random() * count);
        const b = Math.floor(random() * count);
        if (a < b && !edges.some((edge) => edge.id === `n${a}-n${b}`)) edges.push(gedge(`n${a}`, `n${b}`, routed(random)));
      }
      // Back edges, some declared as loops, some only cycles, one self loop now and then.
      for (let back = 0; back < 1 + Math.floor(random() * 3); back += 1) {
        const a = Math.floor(random() * count);
        const b = Math.floor(random() * (a + 1));
        if (edges.some((edge) => edge.id === `n${a}-n${b}`)) continue;
        edges.push(gedge(`n${a}`, `n${b}`, random() < 0.6 ? { label: "again", loop: { until: { path: "output.ok", equals: true }, maxPasses: 3 } } : {}));
      }
      const doc = graphDoc(nodes, edges);
      add(total, expectCleanLoops(doc, layoutGraph(doc), true));
    }
    expectRareCrowding(total);
  }, 30_000 + trials * 20);

  // The verifier's adversarial shape (round 1): six seeds, up to 12 steps, up to 4 back edges each with a long pill or a
  // labelled plain cycle, every graph laid out Aggregated and again with some slots made taller (Expanded).
  const perSeed = Math.ceil(trials / 3);
  it(`holds on ${perSeed * 6} adversarial graphs, Aggregated and Expanded: long pills, labelled cycles, self loops beside siblings`, async () => {
    const total = noPills();
    for (const start of [1, 7, 42, 99, 20261022, 31337]) {
      let seed = start;
      const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
      for (let trial = 0; trial < perSeed; trial += 1) {
        await breathe(trial);
        const count = 3 + Math.floor(random() * 10);
        const nodes = Array.from({ length: count }, (_, index) => gnode(`n${index}`, index === 0 ? "input" : "tool"));
        const edges: StudioGraphEdge[] = [];
        for (let index = 1; index < count; index += 1) edges.push(gedge(`n${Math.floor(random() * index)}`, `n${index}`, routed(random)));
        for (let extra = 0; extra < count / 2; extra += 1) {
          const a = Math.floor(random() * count);
          const b = Math.floor(random() * count);
          if (a < b && !edges.some((edge) => edge.id === `n${a}-n${b}`)) edges.push(gedge(`n${a}`, `n${b}`, routed(random)));
        }
        for (let back = 0; back < 1 + Math.floor(random() * 4); back += 1) {
          const a = Math.floor(random() * count);
          const b = Math.floor(random() * (a + 1));
          if (edges.some((edge) => edge.id === `n${a}-n${b}`)) continue;
          edges.push(gedge(`n${a}`, `n${b}`, random() < 0.6
            ? { label: "needs another pass", loop: { until: { path: "output.ok", equals: true }, maxPasses: 3 } } : { label: "retry" }));
        }
        const doc = graphDoc(nodes, edges);
        add(total, expectCleanLoops(doc, layoutGraph(doc), true));
        const heights = new Map(nodes.filter(() => random() < 0.3).map((node) => [node.id, NODE_HEIGHT + 20 * (1 + Math.floor(random() * 8)) + 8]));
        const expanded = layoutGraph(doc, { heights });
        add(total, expectCleanLoops(doc, expanded, true));
        expect(layoutGraph(JSON.parse(JSON.stringify(doc)) as StudioGraphDocument, { heights }), "the same on every layout").toEqual(expanded);
      }
    }
    expectRareCrowding(total);
  }, 30_000 + perSeed * 6 * 40);
});

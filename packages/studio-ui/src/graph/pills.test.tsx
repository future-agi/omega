// Every pill on the map (STUDIO-10X §6.5, lane S2-GRAPH fix rounds 2 and 3): dagre gives each condition pill room like a
// card (forward-routes.ts) and loops' pills are placed against everything drawn (pills.ts), so a loop's pill never sits
// on a condition pill and no loop line runs under one. The graphs are the round-2 verifier's LangGraph shapes (routers
// with conditional branches and a loop from a middle branch, ReAct agents with tools, a plan / fix loop, a self loop on a
// decision), each Aggregated and with taller slots (Expanded), held to every check in loop-layout-checks.ts with no
// crowding allowed. The router's loop is one hook up the column between its branches' pills, and a forward edge is drawn
// from the card's own handle, so it is the same line whether the card has run (76 px) or not (56 px in its 76 px slot).

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioGraphEdge } from "@omega/studio-protocol/client";
import { PillText } from "./EdgeLine.js";
import { drawnRoute } from "./forward-routes.js";
import { layoutGraph, NODE_HEIGHT } from "./layout.js";
import { boxes, expectCleanLoops, forwardPillOf, pillOf, type Doc } from "./loop-layout-checks.js";
import { edgeText } from "./model.js";
import { gedge, gnode, graphDoc } from "./map-test-runs.js";
import { pillWidth } from "./pill-size.js";

const loop = (label: string | undefined, maxPasses = 3): Partial<StudioGraphEdge> =>
  ({ ...(label === undefined ? {} : { label }), loop: { until: { path: "output.ok", equals: true }, maxPasses } });
const cond = (label: string): Partial<StudioGraphEdge> => ({ kind: "conditional", label });

/** The round-2 verifier's shapes (its scratch `fwd.mts`), and the router of its browser attack (`v2-router`). */
const SHAPES: Record<string, Doc> = {
  "router, a loop from the middle branch (v2-router)": graphDoc(
    [gnode("in", "input"), gnode("route", "decision"), gnode("a", "tool"), gnode("b", "tool"), gnode("c", "tool"), gnode("out", "output")],
    [gedge("in", "route"), gedge("route", "a", cond("route = refund")), gedge("route", "b", cond("route = escalate")), gedge("route", "c", cond("route = answer")),
      gedge("b", "route", { id: "more-info", ...loop("needs more info") }), gedge("a", "out"), gedge("b", "out", { kind: "fallback" }), gedge("c", "out")]),
  "ReAct: agent ⇄ tools, tools | end": graphDoc([gnode("start", "input"), gnode("agent", "agent"), gnode("tools", "tool"), gnode("end", "output")], [
    gedge("start", "agent"), gedge("agent", "tools", cond("tools")), gedge("agent", "end", cond("__end__")), gedge("tools", "agent", loop("tool results", 10))
  ]),
  "ReAct with two tools, one looping back": graphDoc(
    [gnode("start", "input"), gnode("agent", "agent"), gnode("search", "tool"), gnode("calc", "tool"), gnode("end", "output")],
    [gedge("start", "agent"), gedge("agent", "search", cond("search")), gedge("agent", "calc", cond("calculate")), gedge("agent", "end", cond("done")),
      gedge("calc", "agent", loop("results", 8)), gedge("search", "end"), gedge("calc", "end", { kind: "fallback" })]),
  "plan, two routes, check, fix back to plan": graphDoc(
    [gnode("in", "input"), gnode("plan", "agent"), gnode("x", "tool"), gnode("y", "tool"), gnode("check", "decision"), gnode("fix", "agent"), gnode("ship", "output")],
    [gedge("in", "plan"), gedge("plan", "x", cond("route = x")), gedge("plan", "y", cond("route = y")), gedge("x", "check"), gedge("y", "check"),
      gedge("check", "fix", cond("verdict = fail")), gedge("check", "ship", cond("verdict = pass")), gedge("fix", "plan", loop("try again"))]),
  "a self loop on a step with two conditional children": graphDoc(
    [gnode("in", "input"), gnode("poll", "tool"), gnode("ok", "agent"), gnode("bad", "agent"), gnode("out", "output")],
    [gedge("in", "poll"), gedge("poll", "poll", loop("not ready", 5)), gedge("poll", "ok", cond("status = done")), gedge("poll", "bad", cond("status = failed")),
      gedge("ok", "out"), gedge("bad", "out")]),
  "router of three, the middle loops back, refund goes on (router3)": graphDoc(
    [gnode("route", "decision"), gnode("a", "tool"), gnode("b", "tool"), gnode("c", "tool"), gnode("done", "tool")],
    [gedge("route", "a", cond("route = refund")), gedge("route", "b", cond("route = escalate")), gedge("a", "done", cond("ok = yes")),
      gedge("route", "c", cond("route = answer")), gedge("b", "route", { id: "again", ...loop("try again") })]),
  "router of three with an input, refund goes on, every branch to the result": graphDoc(
    [gnode("in", "input"), gnode("route", "decision"), gnode("a", "tool"), gnode("b", "tool"), gnode("c", "tool"), gnode("done", "tool"), gnode("out", "output")],
    [gedge("in", "route"), gedge("route", "a", cond("route = refund")), gedge("route", "b", cond("route = escalate")), gedge("route", "c", cond("route = answer")),
      gedge("b", "route", loop("try again")), gedge("a", "done", cond("ok = yes")), gedge("done", "out"), gedge("b", "out", { kind: "fallback" }), gedge("c", "out")])
};

describe("every pill on the map: the verifier's LangGraph shapes", () => {
  for (const [name, doc] of Object.entries(SHAPES)) {
    it(`${name}: every pill clear of every card, line and pill, Aggregated and Expanded`, () => {
      const aggregated = layoutGraph(doc);
      const tally = expectCleanLoops(doc, aggregated);
      expect(tally.forward, "the conditions have pills").toBeGreaterThan(0);
      // Expanded: every step that could repeat (a loop's body) in a taller slot.
      const expanded = layoutGraph(doc, { heights: new Map(doc.nodes.map((node, index) => [node.id, NODE_HEIGHT + 20 * (index % 4) + 28])) });
      expectCleanLoops(doc, expanded);
    });
  }

  it("the router's loop from its middle branch is one hook up the column between the branches, its pill beside it in the router's row", () => {
    const doc = SHAPES["router, a loop from the middle branch (v2-router)"]!;
    const layout = layoutGraph(doc);
    const cards = boxes(layout);
    const route = layout.routes.get("more-info")!;
    const [escalate, router, refund] = [cards.get("b")!, cards.get("route")!, cards.get("a")!];
    // Refund stands to Escalate's right and Answer to its left, so the loop goes round the rows: the column just beside
    // Escalate is clear of every card and pill from its row up to the router's, so it is one hook up that column.
    expect(route.kind).toBe("around");
    const hookX = escalate.x + escalate.width + 16;
    expect(route.points).toEqual([
      { x: escalate.x + escalate.width, y: route.points[0]!.y }, { x: hookX, y: route.points[0]!.y },
      { x: hookX, y: route.points[3]!.y }, { x: router.x + router.width, y: route.points[3]!.y }
    ]);
    // Each branch's pill sits on its own line, in the row of pills between the router and the branches; the hook runs
    // between Escalate's pill and Refund's.
    const pill = (id: string) => forwardPillOf(layout.forward.get(id)!.pill!, edgeText(doc.edges.find((edge) => edge.id === id)!)!.short);
    for (const id of ["route-a", "route-b", "route-c"]) {
      const step = layout.forward.get(id)!;
      const target = cards.get(step.target)!;
      expect(step.pill!.x, `${id}'s pill is on the line into its step`).toBe(target.x + target.width / 2);
    }
    expect(pill("route-b").x + pill("route-b").width).toBeLessThan(hookX);
    expect(pill("route-a").x).toBeGreaterThan(hookX);
    // Its own pill is beside the hook, in the router's row (where nothing stands to the right of the hook), not on Refund.
    const loopPill = pillOf(route, edgeText(doc.edges.find((edge) => edge.id === "more-info")!)!.short);
    expect(loopPill.x).toBe(hookX + 6);
    expect(loopPill.y + loopPill.height).toBeLessThanOrEqual(refund.y);
    expectCleanLoops(doc, layout);
  });

  it("router3: the loop's pill is clear of route = refund, and no loop line runs under it", () => {
    const doc = SHAPES["router of three, the middle loops back, refund goes on (router3)"]!;
    const layout = layoutGraph(doc);
    const loopPill = pillOf(layout.routes.get("again")!, "try again · max 3");
    const refund = layout.forward.get("route-a")!;
    const refundPill = forwardPillOf(refund.pill!, "route = refund");
    const apart = loopPill.x + loopPill.width < refundPill.x || refundPill.x + refundPill.width < loopPill.x ||
      loopPill.y + loopPill.height < refundPill.y || refundPill.y + refundPill.height < loopPill.y;
    expect(apart).toBe(true);
    expectCleanLoops(doc, layout);
  });
});

describe("a forward edge as the map draws it", () => {
  it("leaves its source's bottom middle, runs across between the rows, and enters its target's top middle", () => {
    const doc = graphDoc([gnode("a", "input"), gnode("b", "tool"), gnode("c", "output")], [gedge("a", "b", cond("go")), gedge("b", "c")]);
    const layout = layoutGraph(doc);
    const cards = boxes(layout);
    const [a, b] = [cards.get("a")!, cards.get("b")!];
    const route = layout.forward.get("a-b")!;
    // A chain is straight: one line down, its pill on it, in the gap between the two cards (dagre kept room for it).
    expect(route.points).toEqual([{ x: a.x + a.width / 2, y: a.y + a.height }, { x: b.x + b.width / 2, y: b.y }]);
    expect(route.pill!.x).toBe(a.x + a.width / 2);
    const pill = forwardPillOf(route.pill!, "go");
    expect(pill.y).toBeGreaterThan(a.y + a.height);
    expect(pill.y + pill.height).toBeLessThan(b.y);
  });

  it("is drawn from the handles where the cards are drawn, and the library's own step only while a card is taller than its slot", () => {
    const points = [{ x: 100, y: 76 }, { x: 100, y: 92 }, { x: 300, y: 92 }, { x: 300, y: 140 }];
    // A card that has not run (56 px) inside its 76 px slot: the line starts at its own handle.
    expect(drawnRoute(points, 58.5, 137.5)).toEqual([{ x: 100, y: 58.5 }, { x: 100, y: 92 }, { x: 300, y: 92 }, { x: 300, y: 137.5 }]);
    // A card drawn taller than its slot (its error opened, before the layout caught up): not along the old route.
    expect(drawnRoute(points, 120, 137.5)).toBeUndefined();
    expect(drawnRoute([{ x: 100, y: 76 }, { x: 100, y: 140 }], 58.5, 137.5)).toEqual([{ x: 100, y: 58.5 }, { x: 100, y: 137.5 }]);
  });
});

describe("a pill's room", () => {
  it("holds its text in any script: wide glyphs, capitals and digits are kept wider than lowercase", () => {
    // Measured in the round-2 verifier's run (12 px Inter, 8 px padding, 1 px border, in all three engines): a pill's
    // natural width was 111 px for the CJK label, 180 px for the long capitals; the room kept is wider than both.
    expect(pillWidth("需要修改 · max 3")).toBeGreaterThanOrEqual(111);
    expect(pillWidth("RETRY ON HTTP 5… · max 3")).toBeGreaterThanOrEqual(180);
    expect(pillWidth("WWWWWWWWWWWWWWWWWWWWWWWW")).toBeGreaterThanOrEqual(24 * 12);
    // Draft and review's pill: lowercase Latin at 7.25 px a letter, the digit and m and w wider (146 px before fix round 2).
    expect(pillWidth("needs work · max 3")).toBe(144);
    expect(pillWidth(undefined)).toBe(0);
  });

  it("a loop pill's ceiling is drawn apart from its condition, so only the condition can ever end in …", () => {
    const text = edgeText({ label: "需要修改", condition: null, loop: { until: { path: "output.ok", equals: true }, maxPasses: 3 } })!;
    expect(text).toEqual({ full: "需要修改 · max 3", short: "需要修改 · max 3", ceiling: " · max 3" });
    expect(renderToStaticMarkup(<PillText text={text} />))
      .toBe('<span class="pill-cut">需要修改</span><span class="pill-ceiling" data-testid="pill-ceiling"> · max 3</span>');
    // A long condition is cut before the ceiling here too.
    const long = edgeText({ label: "retry while the upstream returns 5xx", condition: null, loop: { until: { path: "output.ok", equals: true }, maxPasses: 10 } })!;
    expect(long.short.endsWith(" · max 10")).toBe(true);
    expect(renderToStaticMarkup(<PillText text={long} />)).toContain('<span class="pill-ceiling" data-testid="pill-ceiling"> · max 10</span>');
    // A condition pill has no ceiling.
    expect(renderToStaticMarkup(<PillText text={{ full: "route = refund", short: "route = refund" }} />)).toBe('<span class="pill-cut">route = refund</span>');
  });
});

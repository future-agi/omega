// The Handoffs overlay's pure parts and its route card: a route leaves and enters its nodes at their borders, bows to
// its own right (so a route and its reverse never overlap), and the card says the policy and this run's delegations.
// The team About section summarises the instructions. Hand-written values (deterministic).
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { STUDIO_HANDOFFS_PROTOCOL, type StudioGraphDocument, type StudioHandoffGraph, type StudioHandoffRoute } from "@omega/studio-protocol/client";
import { layoutGraph } from "../graph/layout.js";
import { instructionsSummary, INSTRUCTIONS_SUMMARY_MAX } from "../team/TeamAgentAbout.js";
import { HandoffCard } from "./HandoffCard.js";
import { borderPoint, ROUTE_MIN_BOW, routePath, type Box } from "./route-geometry.js";

const top = { x: 0, y: 0, width: 200, height: 60 };
const bottom = { x: 0, y: 300, width: 200, height: 60 };

const route: StudioHandoffRoute = {
  id: "a->b", fromNodeId: "a", toNodeId: "b", fromAgentId: "researcher", toAgentId: "writer", declaredIn: ["handoffs", "handoffPolicies"],
  requireApproval: true, policy: { purpose: "Hand the notes to the writer", trustLevel: "trusted", trustDomain: null, escalationAgentId: null,
    expectedEvidence: ["notes"] }, edgeIds: ["a-b"]
};
const graph: StudioHandoffGraph = {
  protocol: STUDIO_HANDOFFS_PROTOCOL, entryId: "handoffs", routes: [route], elsewhere: [], edges: [],
  agents: [
    { agentId: "researcher", name: "Researcher", model: "m", description: null, instructions: "", nodeIds: ["a"], tools: null, handoffs: ["writer"] },
    { agentId: "writer", name: "Writer", model: "m", description: null, instructions: "", nodeIds: ["b"], tools: [], handoffs: [] }
  ]
};

/** How many of 201 points of the drawn curve lie on one of the cards. */
const onCards = (d: string, cards: readonly Box[]) => {
  const [x0, y0, x1, y1, x2, y2] = d.match(/-?\d+(\.\d+)?/g)!.map(Number) as [number, number, number, number, number, number];
  return Array.from({ length: 201 }, (_, step) => step / 200).filter((t) => {
    const x = (1 - t) ** 2 * x0 + 2 * t * (1 - t) * x1 + t ** 2 * x2, y = (1 - t) ** 2 * y0 + 2 * t * (1 - t) * y1 + t ** 2 * y2;
    return cards.some((card) => x > card.x && x < card.x + card.width && y > card.y && y < card.y + card.height);
  }).length;
};

describe("the Handoffs overlay (hand-written, deterministic)", () => {
  it("draws a route from border to border, bowed to its right, so its reverse bows the other way", () => {
    const down = routePath(top, bottom);
    const up = routePath(bottom, top);
    expect(down.start.y).toBeGreaterThanOrEqual(60 - 1e-9);
    expect(down.end.y).toBeLessThanOrEqual(300 + 1e-9);
    // Going down, the right-hand side is -x; going up it is +x.
    expect(down.middle.x).toBeLessThan(100 - ROUTE_MIN_BOW / 4);
    expect(up.middle.x).toBeGreaterThan(100 + ROUTE_MIN_BOW / 4);
    expect(borderPoint(top, { x: 100, y: 30 })).toEqual({ x: 100, y: 30 });
    expect(borderPoint(top, { x: 400, y: 30 })).toEqual({ x: 200, y: 30 });
  });

  it("leads a route and its lock past the cards between its two steps, by the smallest change", () => {
    const from = { x: 145, y: 0, width: 240, height: 76 }, to = { x: 145, y: 288, width: 240, height: 76 };
    for (const count of [1, 2, 3, 4, 5, 6]) {
      // `count` steps side by side, 50 px apart, centred between the two.
      const between = Array.from({ length: count }, (_, at) => ({ x: 265 - (count * 290 - 50) / 2 + at * 290, y: 144, width: 240, height: 76 }));
      for (const [a, b] of [[from, to], [to, from]] as const) {
        const path = routePath(a, b, [from, to, ...between]);
        expect(onCards(path.d, between), `${count} side by side`).toBe(0);
        // The lock (a circle of 11 px) touches none either.
        expect(between.some((card) => path.middle.x + 11 > card.x && path.middle.x - 11 < card.x + card.width && path.middle.y + 11 > card.y && path.middle.y - 11 < card.y + card.height)).toBe(false);
        // Still bowed to its own right.
        expect(Math.sign(265 - path.middle.x)).toBe(a === from ? 1 : -1);
      }
      if (count === 2) expect(onCards(routePath(from, to).d, between), "two side by side stand in the usual way").toBeGreaterThan(20);
    }
    // A way that is free stays as it is, and a group around the two is no card in it.
    expect(routePath(top, bottom, [top, bottom, { x: -400, y: -100, width: 1000, height: 600 }, { x: 900, y: 150, width: 240, height: 76 }])).toEqual(routePath(top, bottom));
  });

  it.each([3, 4, 5, 6])("keeps the routes of a desk and %i specialists side by side at the map", (count) => {
    const team = Array.from({ length: count }, (_, at) => `specialist${at}`);
    const layout = layoutGraph({
      nodes: ["input", "desk", ...team, "final"].map((id) => ({ id, localId: id, kind: "agent", parentId: null, name: id })),
      edges: [["input", "desk"], ...team.flatMap((id) => [["desk", id], [id, "final"]])]
        .map(([source, target]) => ({ id: `${source}-${target}`, source, target, parentId: null, condition: null, conditionText: null }))
    } as unknown as StudioGraphDocument);
    const boxes = new Map<string, Box>(layout.nodes.map(({ id, x, y, width, height }) => [id, { x, y, width, height }]));
    const cards = [...boxes.values()];
    const left = Math.min(...cards.map((card) => card.x)), right = Math.max(...cards.map((card) => card.x + card.width));
    const upper = Math.min(...cards.map((card) => card.y)), lower = Math.max(...cards.map((card) => card.y + card.height));
    for (const [source, target] of team.flatMap((id) => [["desk", id], [id, "desk"]] as const)) {
      const from = boxes.get(source)!, to = boxes.get(target)!;
      const { d, middle } = routePath(from, to, cards);
      const outside = Math.max(left - middle.x, middle.x - right, upper - middle.y, middle.y - lower);
      expect(outside, `${source} to ${target}: the lock stays at the map`).toBeLessThanOrEqual(120);
      // It leaves its usual way only for one that is free.
      if (d !== routePath(from, to).d) expect(onCards(d, cards.filter((card) => card !== from && card !== to)), `${source} to ${target}`).toBe(0);
    }
  });

  it("the card says the approval it needs, the policy, and this run's delegations", () => {
    const delegation = {
      protocol: STUDIO_HANDOFFS_PROTOCOL, kind: "delegated", taskId: "task-1", workflowRunId: "w", edgeId: "a-b", targetNodeId: "b",
      from: { kind: "agent", agentId: "researcher", name: "Researcher" }, to: { kind: "agent", agentId: "writer", name: "Writer" },
      objective: "Execute workflow node 'b' in 'Support handoffs'.", approvalRequirements: ["handoff_route_approval"], timestamp: "2026-10-14T10:00:00.000Z"
    } as const;
    const html = renderToStaticMarkup(<HandoffCard fold={{ route, delegations: [delegation] }} graph={graph} runId="run-1" close={() => undefined} />);
    expect(html).toContain("Researcher → Writer");
    expect(html).toContain("Needed: a run waits for an approval before the target starts");
    expect(html).toContain("Hand the notes to the writer");
    expect(html).toContain('data-testid="handoff-delegation"');
    expect(html).not.toContain("handoff:");
    // The runtime's own sentence for a step without a description names the code: the card says it by the agents' names.
    expect(html).toContain("Researcher handed the work to Writer.");
    expect(html).not.toContain("Execute workflow node");
    const told = renderToStaticMarkup(<HandoffCard fold={{ route, delegations: [{ ...delegation, objective: "Write the answer." }] }} graph={graph} runId="run-1" close={() => undefined} />);
    expect(told).toContain("Write the answer.");
    const none = renderToStaticMarkup(<HandoffCard fold={{ route, delegations: [] }} graph={graph} runId="run-1" close={() => undefined} />);
    expect(none).toContain("No delegation along this route in this run.");
  });

  it("summarises an agent's instructions as their first sentence, whole when short", () => {
    expect(instructionsSummary("Sort the request and pass it on. Hand it to the researcher when facts are needed."))
      .toBe("Sort the request and pass it on.");
    expect(instructionsSummary("  One line\nwithout a stop  ")).toBe("One line without a stop");
    const long = `${"word ".repeat(80)}end.`;
    expect(instructionsSummary(long).length).toBeLessThanOrEqual(INSTRUCTIONS_SUMMARY_MAX + 1);
    expect(instructionsSummary(long).endsWith("…")).toBe(true);
  });
});

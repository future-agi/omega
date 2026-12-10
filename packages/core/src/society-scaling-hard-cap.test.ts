import { describe, expect, it } from "vitest";
import { planElasticScaling, type OrgNode, type WorkItem } from "./society-scaling.js";

const items = (n: number): WorkItem[] =>
  Array.from({ length: n }, (_, i) => ({ id: `w${i}`, goal: `goal-${i}` }));

function assignedItems(node: OrgNode | null): WorkItem[] {
  return node ? [...node.items, ...node.children.flatMap(assignedItems)] : [];
}

function countAgents(node: OrgNode | null): number {
  return node ? 1 + node.items.length + node.children.reduce((sum, child) => sum + countAgents(child), 0) : 0;
}

// W4-A06-2: these caps cross rounded team/management boundaries. The base
// admits all items and exceeds each cap; assertions check the actual org too.
describe("elastic scaling hard agent cap", () => {
  it.each([
    { boundary: "second team", spanOfControl: 5, count: 6, maxAgents: 8, admitted: 5, agents: 6, teams: 1, depth: 1 },
    { boundary: "first middle layer", spanOfControl: 5, count: 26, maxAgents: 34, admitted: 25, agents: 31, teams: 5, depth: 2 },
    { boundary: "second middle layer", spanOfControl: 5, count: 126, maxAgents: 160, admitted: 125, agents: 156, teams: 25, depth: 3 },
    { boundary: "binary middle layer", spanOfControl: 2, count: 5, maxAgents: 10, admitted: 4, agents: 7, teams: 2, depth: 2 },
    { boundary: "ternary middle layer", spanOfControl: 3, count: 10, maxAgents: 15, admitted: 9, agents: 13, teams: 3, depth: 2 }
  ])("defers overflow at the $boundary boundary", ({ spanOfControl, count, maxAgents, admitted, agents, teams, depth }) => {
    const work = items(count);
    const result = planElasticScaling(work, { spanOfControl, maxAgents });

    expect(result.totalAgents).toBeLessThanOrEqual(maxAgents);
    expect(countAgents(result.root)).toBeLessThanOrEqual(maxAgents);
    expect(result.totalAgents).toBe(agents);
    expect(countAgents(result.root)).toBe(agents);
    expect(result.totalTeams).toBe(teams);
    expect(result.depth).toBe(depth);
    expect(assignedItems(result.root)).toEqual(work.slice(0, admitted));
    expect(result.deferred).toEqual(work.slice(admitted));
    expect([...assignedItems(result.root), ...result.deferred]).toEqual(work);
    // The next item requires a new team or manager layer that does not fit.
    expect(planElasticScaling(work.slice(0, admitted + 1), { spanOfControl }).totalAgents)
      .toBeGreaterThan(maxAgents);
  });

  it.each([
    { count: 5, maxAgents: 6 },
    { count: 6, maxAgents: 9 },
    { count: 25, maxAgents: 31 },
    { count: 26, maxAgents: 35 },
    { count: 125, maxAgents: 156 },
    { count: 126, maxAgents: 161 }
  ])("admits all $count workers when the exact org fits $maxAgents agents", ({ count, maxAgents }) => {
    const work = items(count);
    const result = planElasticScaling(work, { spanOfControl: 5, maxAgents });

    expect(result.totalAgents).toBe(maxAgents);
    expect(countAgents(result.root)).toBe(maxAgents);
    expect(assignedItems(result.root)).toEqual(work);
    expect(result.deferred).toEqual([]);
    expect(result).toEqual(planElasticScaling(work, { spanOfControl: 5 }));
  });

  it.each([1, 1.5, 1.99])("defers a lone worker when cap %s cannot also fund its lead", (maxAgents) => {
    const work = items(1);
    const result = planElasticScaling(work, { spanOfControl: 100, maxAgents });

    expect(result.totalAgents).toBeLessThanOrEqual(maxAgents);
    expect(result.root).toBeNull();
    expect(result.totalAgents).toBe(0);
    expect(result.totalTeams).toBe(0);
    expect(result.depth).toBe(0);
    expect(result.deferred).toEqual(work);
  });

  it("keeps every deferred item in backlog order across multiple removed teams", () => {
    const work = items(40);
    const result = planElasticScaling(work, { spanOfControl: 5, maxAgents: 8 });

    expect(result.totalAgents).toBe(6);
    expect(assignedItems(result.root)).toEqual(work.slice(0, 5));
    expect(result.deferred).toEqual(work.slice(5));
    expect([...assignedItems(result.root), ...result.deferred]).toEqual(work);
  });

  it.each([1, 1.75])("preserves legacy unary capacity admission for span %s", (spanOfControl) => {
    const work = items(6);
    for (const [maxAgents, admitted] of [[1, 0], [2, 1], [3, 1], [8, 4]] as const) {
      const result = planElasticScaling(work, { spanOfControl, maxAgents });
      expect(result.totalAgents).toBeLessThanOrEqual(maxAgents);
      expect(assignedItems(result.root)).toEqual(work.slice(0, admitted));
      expect(result.deferred).toEqual(work.slice(admitted));
      expect(result.root).toEqual(planElasticScaling(work.slice(0, admitted)).root);
    }
  });

  it.each([0, -1, NaN, Infinity, -Infinity])("preserves the fail-soft uncapped behavior for cap %s", (maxAgents) => {
    const work = items(6);
    expect(planElasticScaling(work, { spanOfControl: 5, maxAgents }))
      .toEqual(planElasticScaling(work, { spanOfControl: 5 }));
  });

  it.each([0, 0.75, -1, NaN, Infinity, -Infinity, 5.75])("counts the hierarchy using the normalized span %s", (spanOfControl) => {
    const work = items(6);
    const result = planElasticScaling(work, { spanOfControl, maxAgents: 8 });
    expect(result.totalAgents).toBe(6);
    expect(assignedItems(result.root)).toEqual(work.slice(0, 5));
    expect(result.deferred).toEqual(work.slice(5));
  });

  it("keeps an empty backlog empty under a valid cap", () => {
    expect(planElasticScaling([], { spanOfControl: 5, maxAgents: 8 }))
      .toEqual(planElasticScaling([]));
  });
});

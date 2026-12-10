import { describe, expect, it } from "vitest";
import { layersNeeded, planElasticScaling, type WorkItem } from "./society-scaling.js";

const items = (n: number): WorkItem[] =>
  Array.from({ length: n }, (_, i) => ({ id: `w${i}`, goal: `goal-${i}` }));

describe("planElasticScaling (demand-driven, span-of-control org growth)", () => {
  it("small work → a single flat team (no manager layer)", () => {
    const p = planElasticScaling(items(3), { spanOfControl: 5 });
    expect(p.depth).toBe(1);
    expect(p.root?.kind).toBe("team");
    expect(p.totalTeams).toBe(1);
    expect(p.root?.items).toHaveLength(3);
    expect(p.totalAgents).toBe(4); // 3 workers + 1 lead
  });

  it("outgrowing one team adds a root manager (depth 2)", () => {
    const p = planElasticScaling(items(12), { spanOfControl: 5 });
    expect(p.totalTeams).toBe(3); // ceil(12/5)
    expect(p.depth).toBe(2); // 3 teams ≤ span → one root over them
    expect(p.root?.kind).toBe("manager");
    expect(p.root?.children).toHaveLength(3);
  });

  it("adds a mid-management layer when teams exceed span (depth 3)", () => {
    const p = planElasticScaling(items(40), { spanOfControl: 5 });
    expect(p.totalTeams).toBe(8); // ceil(40/5)
    // 8 teams > span 5 → group into 2 mid-managers, then a root → depth 3
    expect(p.depth).toBe(3);
    expect(p.root?.kind).toBe("manager");
  });

  it("every work item is covered by exactly one leaf team", () => {
    const p = planElasticScaling(items(23), { spanOfControl: 4 });
    const covered: string[] = [];
    const walk = (n: NonNullable<typeof p.root>): void => {
      if (n.kind === "team") covered.push(...n.items.map((i) => i.id));
      else n.children.forEach((c) => walk(c));
    };
    if (p.root) walk(p.root);
    expect(new Set(covered).size).toBe(23);
  });

  it("maxAgents bounds the org and DEFERS overflow (never silently drops)", () => {
    const p = planElasticScaling(items(100), { spanOfControl: 5, maxAgents: 12 });
    expect(p.totalAgents).toBeLessThanOrEqual(12);
    expect(p.deferred.length).toBeGreaterThan(0);
    // covered + deferred accounts for all work
    const covered: string[] = [];
    const walk = (n: NonNullable<typeof p.root>): void => {
      if (n.kind === "team") covered.push(...n.items.map((i) => i.id));
      else n.children.forEach((c) => walk(c));
    };
    if (p.root) walk(p.root);
    expect(covered.length + p.deferred.length).toBe(100);
  });

  it("is fail-soft: empty / odd input never throws", () => {
    expect(planElasticScaling([]).root).toBeNull();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(planElasticScaling(null as any).root).toBeNull();
    expect(planElasticScaling(items(5), { spanOfControl: 0 }).totalTeams).toBeGreaterThan(0); // span coerced
  });

  it("layersNeeded matches the org-growth math", () => {
    expect(layersNeeded(3, 5)).toBe(1); // one flat team
    expect(layersNeeded(12, 5)).toBe(2); // teams under a root
    expect(layersNeeded(40, 5)).toBe(3); // + a mid layer
    expect(layersNeeded(0, 5)).toBe(0);
  });
});

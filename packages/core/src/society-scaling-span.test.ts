import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  OMEGA_SOCIETY_SCALING_PROTOCOL,
  layersNeeded,
  planElasticScaling,
  type OrgNode,
  type WorkItem
} from "./society-scaling.js";

const items = (n: number): WorkItem[] =>
  Array.from({ length: n }, (_, i) => ({ id: `w${i}`, goal: `goal-${i}` }));

function withinDeadline<T>(operation: () => T): T {
  let result: T | undefined;
  // A V8 timeout interrupts synchronous loops; an event-loop timer cannot do that.
  expect(() => {
    result = runInNewContext("operation()", { operation }, { timeout: 100 });
  }, "spanOfControl must not block synchronous planning").not.toThrow();
  return result as T;
}

const team = (id: string, work: readonly WorkItem[]): OrgNode => ({
  id, kind: "team", items: work, children: [], headcount: work.length + 1
});
const manager = (id: string, children: readonly OrgNode[], headcount: number): OrgNode => ({
  id, kind: "manager", items: [], children, headcount
});
const plan = (root: OrgNode | null, depth: number, totalTeams: number, deferred: readonly WorkItem[] = []) => ({
  protocol: OMEGA_SOCIETY_SCALING_PROTOCOL,
  root, depth, totalTeams, totalAgents: root?.headcount ?? 0, deferred
});

// These are existing public exports; the base fails on the timeout assertion, not module loading.
describe("elastic scaling with a unary span", () => {
  it.each([1, 1.75])("span %s promptly uses the default grouping for multiple items", (spanOfControl) => {
    for (const count of [2, 6, 26]) {
      const work = items(count);
      const actual = withinDeadline(() => planElasticScaling(work, { spanOfControl }));
      expect(actual).toEqual(planElasticScaling(work));
    }
  });

  it.each([1, 1.75])("span %s promptly estimates layers with the default grouping", (spanOfControl) => {
    for (const [count, depth] of [[1.25, 1], [2, 1], [6, 2], [26, 3]] as const) {
      expect(withinDeadline(() => layersNeeded(count, spanOfControl))).toBe(depth);
    }
  });

  it("retains unary capacity admission before applying the multi-item fallback", () => {
    const work = items(6);
    const actual = withinDeadline(() => planElasticScaling(work, { spanOfControl: 1, maxAgents: 8 }));
    expect(actual).toEqual(plan(team("team-1", work.slice(0, 4)), 1, 1, work.slice(4)));
  });

  it.each([1, 1.75])("span %s preserves previously terminating empty and single-item plans", (spanOfControl) => {
    expect(withinDeadline(() => planElasticScaling([], { spanOfControl }))).toEqual(plan(null, 0, 0));
    const work = items(1);
    expect(withinDeadline(() => planElasticScaling(work, { spanOfControl })))
      .toEqual(plan(team("team-1", work), 1, 1));
    for (const count of [0, -1, NaN, Infinity, -Infinity]) {
      expect(withinDeadline(() => layersNeeded(count, spanOfControl))).toBe(0);
    }
    for (const count of [0.5, 1]) {
      expect(withinDeadline(() => layersNeeded(count, spanOfControl))).toBe(1);
    }
  });

  it.each([1, 1.75])("span %s preserves cap-limited zero- and one-item plans", (spanOfControl) => {
    for (const count of [1, 3]) {
      const work = items(count);
      expect(withinDeadline(() => planElasticScaling(work, { spanOfControl, maxAgents: 1 })))
        .toEqual(plan(null, 0, 0, work));
      for (const maxAgents of [2, 3]) {
        expect(withinDeadline(() => planElasticScaling(work, { spanOfControl, maxAgents })))
          .toEqual(plan(team("team-1", work.slice(0, 1)), 1, 1, work.slice(1)));
      }
    }
  });
});

describe("elastic scaling span compatibility", () => {
  const work = items(6);
  const binaryRoot = manager("mgr-root", [
    manager("mgr-L2-1", [team("team-1", work.slice(0, 2)), team("team-2", work.slice(2, 4))], 7),
    manager("mgr-L2-2", [team("team-3", work.slice(4))], 4)
  ], 12);
  const ternaryRoot = manager("mgr-root", [team("team-1", work.slice(0, 3)), team("team-2", work.slice(3))], 9);
  const defaultRoot = manager("mgr-root", [team("team-1", work.slice(0, 5)), team("team-2", work.slice(5))], 9);

  it.each([
    { span: 2, expected: plan(binaryRoot, 3, 3) },
    { span: 2.75, expected: plan(binaryRoot, 3, 3) },
    { span: 3, expected: plan(ternaryRoot, 2, 2) },
    { span: 5, expected: plan(defaultRoot, 2, 2) },
    { span: 8, expected: plan(team("team-1", work), 1, 1) }
  ])("keeps the exact plan for valid span $span", ({ span, expected }) => {
    expect(withinDeadline(() => planElasticScaling(work, { spanOfControl: span }))).toEqual(expected);
    expect(withinDeadline(() => layersNeeded(work.length, span))).toBe(expected.depth);
  });

  it("keeps the omitted and undefined default span", () => {
    expect(withinDeadline(() => planElasticScaling(work))).toEqual(plan(defaultRoot, 2, 2));
    expect(withinDeadline(() => planElasticScaling(work, undefined))).toEqual(plan(defaultRoot, 2, 2));
    expect(withinDeadline(() => layersNeeded(work.length))).toBe(2);
    expect(withinDeadline(() => layersNeeded(work.length, undefined))).toBe(2);
  });

  it.each([0, 0.75, -1, NaN, Infinity, -Infinity])("keeps the fail-soft default for span %s", (spanOfControl) => {
    expect(withinDeadline(() => planElasticScaling(work, { spanOfControl }))).toEqual(plan(defaultRoot, 2, 2));
    expect(withinDeadline(() => layersNeeded(work.length, spanOfControl))).toBe(2);
  });
});

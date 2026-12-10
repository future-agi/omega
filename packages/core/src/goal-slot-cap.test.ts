import { describe, expect, it, vi } from "vitest";
import { createInMemoryElitePool, type IslandSpec } from "./distributed-rsi.js";
import * as multiGoal from "./multi-goal-rsi.js";
import { runHierarchicalGoalRsi } from "./hierarchical-goal-rsi.js";
import type { GoalAllocator, MultiGoalSpec } from "./multi-goal-rsi.js";

function goal(id: string, dispatched: string[], islandCount = 1, minSlots = 1): MultiGoalSpec {
  const evaluator = { async evaluate() { return { passes: true, fitness: 0.25 }; } };
  const islands: IslandSpec[] = Array.from({ length: islandCount }, (_, i) => ({
    id: `${id}-${i}`,
    evaluator,
    makeInput(seed: string | undefined) {
      dispatched.push(`${id}-${i}`);
      let source = seed ?? "fixed";
      return {
        goal: id,
        artifact: { readSource: () => source, writeSource: (next: string) => { source = next; } },
        evaluator,
        consciousness: { memory: [], learnings: [], identity: { name: id }, generation: 0 },
        codegen: { async improve(current: string) { return { source: current }; } }
      };
    }
  }));
  return { id, description: id, islands, elitePool: createInMemoryElitePool(), minSlots };
}

function options() {
  return {
    sampler: { uniform: () => 0.5 },
    epochs: 2,
    islandBudget: 1,
    evaluationsPerElite: 1,
    draws: 8
  };
}

function capacityError(allocatedSlots: number, totalIslandSlots: number) {
  return {
    name: "IslandSlotCapacityError",
    allocatedSlots,
    totalIslandSlots,
    message: `Allocated island slots (${allocatedSlots}) exceed totalIslandSlots (${totalIslandSlots}).`
  };
}

const overAllocator: GoalAllocator = (goals) => new Map(goals.map((g) => [g.id, 1]));

describe("island slot capacity admission", () => {
  it("refuses infeasible floors before any flat-run dispatch", async () => {
    const dispatched: string[] = [];
    const goals = [goal("a", dispatched), goal("b", dispatched)];
    const recalls = goals.map((g) => vi.spyOn(g.elitePool, "recallFrontier"));
    // At RC1 this resolves after dispatching both islands against a one-slot cap.
    await expect(multiGoal.runMultiGoalRsi(goals, {
      ...options(), totalIslandSlots: 1
    })).rejects.toMatchObject(capacityError(2, 1));
    expect(dispatched).toEqual([]);
    for (const recall of recalls) expect(recall).not.toHaveBeenCalled();
  });

  it("rejects an infeasible direct allocation with a public typed error", () => {
    const goals = [goal("a", []), goal("b", [])];
    let thrown: unknown;
    try {
      multiGoal.marginalProgressAllocator(goals, new Map(), 1);
    } catch (error) {
      thrown = error;
    }
    // Check the defect first, not an import that is absent at RC1.
    expect(thrown).toMatchObject(capacityError(2, 1));
    expect(thrown).toBeInstanceOf(RangeError);
    expect(thrown).toBeInstanceOf(Reflect.get(multiGoal, "IslandSlotCapacityError"));
  });

  it("reports the untrimmed total for larger explicit floors", () => {
    expect(() => multiGoal.marginalProgressAllocator([
      goal("a", [], 3, 3), goal("b", [], 2, 2)
    ], new Map(), 4)).toThrowError(expect.objectContaining(capacityError(5, 4)));
  });

  it("rejects an over-cap custom flat allocator before any dispatch", async () => {
    const dispatched: string[] = [];
    await expect(multiGoal.runMultiGoalRsi([goal("a", dispatched), goal("b", dispatched)], {
      ...options(), totalIslandSlots: 1, allocator: overAllocator
    })).rejects.toMatchObject(capacityError(2, 1));
    expect(dispatched).toEqual([]);
  });

  it("does not let an unfunded goal's negative allocation offset funded slots", async () => {
    const dispatched: string[] = [];
    await expect(multiGoal.runMultiGoalRsi([
      goal("a", dispatched), goal("b", dispatched), goal("unfunded", dispatched)
    ], {
      ...options(), totalIslandSlots: 1,
      allocator: () => new Map([["a", 1], ["b", 1], ["unfunded", -1]])
    })).rejects.toMatchObject(capacityError(2, 1));
    expect(dispatched).toEqual([]);
  });

  for (const allocator of [undefined, overAllocator]) {
    it(`refuses the entire expanded epoch with the ${allocator ? "custom" : "default"} allocator`, async () => {
      const dispatched: string[] = [];
      const primary = goal("primary", dispatched);
      const child = goal("child", dispatched);
      const primaryRecall = vi.spyOn(primary.elitePool, "recallFrontier");
      const childRecall = vi.spyOn(child.elitePool, "recallFrontier");
      const decompose = vi.fn(() => {
        primaryRecall.mockClear();
        return [child];
      });
      // Epoch one fits. At RC1 epoch two dispatches both primary and child.
      await expect(runHierarchicalGoalRsi(primary, {
        ...options(), totalIslandSlots: 1, decomposer: { decompose },
        ...(allocator ? { allocator } : {})
      })).rejects.toMatchObject(capacityError(2, 1));
      expect(dispatched).toEqual(["primary-0"]);
      expect(decompose).toHaveBeenCalledTimes(1);
      expect(primaryRecall).not.toHaveBeenCalled();
      expect(childRecall).not.toHaveBeenCalled();
    });
  }

  it("rejects an over-cap initial hierarchy before any dispatch", async () => {
    const dispatched: string[] = [];
    const decompose = vi.fn(() => []);
    await expect(runHierarchicalGoalRsi(goal("primary", dispatched, 2, 2), {
      ...options(), totalIslandSlots: 1, decomposer: { decompose }
    })).rejects.toMatchObject(capacityError(2, 1));
    expect(dispatched).toEqual([]);
    expect(decompose).not.toHaveBeenCalled();
  });

  it("preserves flat results and dispatch order when allocations fit the cap", async () => {
    const run = async (totalIslandSlots?: number) => {
      const dispatched: string[] = [];
      const result = await multiGoal.runMultiGoalRsi([goal("a", dispatched), goal("b", dispatched)], {
        ...options(), ...(totalIslandSlots !== undefined ? { totalIslandSlots } : {})
      });
      return { result, dispatched };
    };
    const implicit = await run();
    expect(await run(2)).toEqual(implicit);
    expect(await run(3)).toEqual(implicit);
    expect(implicit.result.allocationByEpoch).toEqual([{ a: 1, b: 1 }, { a: 1, b: 1 }]);
    expect(implicit.result.goals.a.fitnessByEpoch).toEqual([0.25, 0.25]);
    expect(implicit.dispatched).toEqual(["a-0", "b-0", "a-0", "b-0"]);
  });

  it("keeps the implicit hierarchical cap growing and accepts a fitting explicit cap", async () => {
    const run = async (totalIslandSlots?: number) => {
      const dispatched: string[] = [];
      const child = goal("child", dispatched);
      const result = await runHierarchicalGoalRsi(goal("primary", dispatched), {
        ...options(), decomposer: { decompose: () => [child] },
        ...(totalIslandSlots !== undefined ? { totalIslandSlots } : {})
      });
      return { result, dispatched };
    };
    const implicit = await run();
    expect(await run(2)).toEqual(implicit);
    expect(implicit.result.allocationByEpoch).toEqual([{ primary: 1 }, { primary: 1, child: 1 }]);
    expect(implicit.dispatched).toEqual(["primary-0", "primary-0", "child-0"]);
  });

  it("preserves a fitting custom allocation without rewriting its plan", async () => {
    const dispatched: string[] = [];
    const result = await multiGoal.runMultiGoalRsi([goal("a", dispatched), goal("b", dispatched)], {
      ...options(), totalIslandSlots: 1,
      allocator: () => new Map([["a", 0], ["b", 1]])
    });
    expect(result.allocationByEpoch).toEqual([{ a: 0, b: 1 }, { a: 0, b: 1 }]);
    expect(dispatched).toEqual(["b-0", "b-0"]);
    expect(result.goals.a.fitnessByEpoch).toEqual([0, 0]);
  });

  it("preserves zero-budget and empty-goal no-ops", async () => {
    const dispatched: string[] = [];
    const goals = [goal("a", dispatched), goal("b", dispatched)];
    expect([...multiGoal.marginalProgressAllocator(goals, new Map(), 0)]).toEqual([["a", 0], ["b", 0]]);
    const result = await multiGoal.runMultiGoalRsi(goals, { ...options(), totalIslandSlots: 0 });
    expect(result.allocationByEpoch).toEqual([{ a: 0, b: 0 }, { a: 0, b: 0 }]);
    expect(dispatched).toEqual([]);
    const empty = await multiGoal.runMultiGoalRsi([], options());
    expect(empty.stoppedReason).toBe("all_targets_reached");
  });
});

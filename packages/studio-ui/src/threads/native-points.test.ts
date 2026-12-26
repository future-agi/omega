// The names and values of a LangGraph run's saved points, from what the history of one holds (recorded from LangGraph 1.2.22, cut).
import type { StudioCheckpointState } from "@omega/studio-protocol/client";
import { describe, expect, it } from "vitest";
import { humanNode, checkpointWords } from "./history-words.js";
import {
  isNativePoint,
  nativeChange,
  nativeDoneBy,
  nativeLastStep,
  nativeName,
  nativeWhere,
  pointState,
} from "./native-points.js";
import { savedPointTitle } from "./saved-point-title.js";

const point = (
  next: readonly string[],
  values: Record<string, unknown> | undefined,
  more: Record<string, unknown> = {},
): StudioCheckpointState =>
  ({
    runId: "run",
    threadId: "thread",
    checkpoint: {
      id: `${next.join()}-${JSON.stringify(values)}`,
      superstep: 0,
      phase: "after_superstep",
      completedNodeIds: [],
      nextNodeIds: next,
      state: {
        input: { claim: "C-307" },
        bridge: { sdkCheckpoint: { threadId: "thread", checkpointNs: "", checkpointId: "1f20" } },
      },
      ...more,
    },
    ...(values === undefined ? {} : { native: { values, next } }),
  }) as unknown as StudioCheckpointState;
const end = point([], undefined, {
  phase: "finished",
  completedNodeIds: ["agent"],
  state: { input: { claim: "C-307" }, steps: [], bridge: { state: "native" } },
});
/** Newest first, as the history gives them. */
const items = [
  end,
  point([], {
    claim: "C-307",
    kind: "water damage",
    cost: 420,
    answer: "420 euros",
    notes: ["a", "b"],
  }),
  point(["finish"], { claim: "C-307", kind: "water damage", cost: 420, notes: ["a", "b"] }),
  point(["estimate", "lookup"], { claim: "C-307", kind: "water damage", notes: ["a"] }),
  point(["classify"], { claim: "C-307", notes: [] }),
  point(["__start__"], { notes: [] }),
];
const title = (index: number) => {
  const at = nativeWhere(items, index, {
    superstep: 0,
    phase: "after_superstep",
    completedNodeIds: [],
  });
  const plain = savedPointTitle({
    where: at,
    state: nativeChange(items, index),
    previous: undefined,
  });
  return checkpointWords(at, nativeName(humanNode)) + plain.slice(checkpointWords(at).length);
};

describe("the saved points of a LangGraph run", () => {
  it("names each by the steps that were done, and what they changed", () => {
    expect(items.map(isNativePoint)).toEqual([false, true, true, true, true, true]);
    expect([5, 4, 3, 2, 1].map(title)).toEqual([
      "at the start",
      'after the input · claim: "C-307"',
      'after Classify · kind: "water damage"',
      "after Estimate, Lookup · cost: 420",
      'after Finish · answer: "420 euros"',
    ]);
    expect(nativeLastStep(items, 0)).toBe("finish");
  });

  it("tells the map which steps were done by then", () => {
    const run = [...items].reverse().map((item) => item.checkpoint);
    expect(run.map((_, index) => nativeDoneBy(run, index))).toEqual([
      [],
      ["__start__"],
      ["__start__", "classify"],
      ["__start__", "classify", "estimate", "lookup"],
      ["__start__", "classify", "estimate", "lookup", "finish"],
      [],
    ]);
  });

  it("holds the graph's own values, and Studio's record where the process gave none", () => {
    expect(pointState(items[2])).toEqual({
      claim: "C-307",
      kind: "water damage",
      cost: 420,
      notes: ["a", "b"],
    });
    expect(pointState(point(["classify"], undefined))).toMatchObject({ input: { claim: "C-307" } });
    expect(pointState(end)).toMatchObject({ steps: [] });
  });

  it("does not guess the step of a point whose run's earlier ones are not there", () => {
    const alone = [items[2]!, { ...items[3]!, runId: "another" }];
    expect(
      checkpointWords(
        nativeWhere(alone, 0, { superstep: 0, phase: "after_superstep", completedNodeIds: [] }),
      ),
    ).toBe("saved");
    expect(nativeChange(alone, 0)).toEqual({});
  });

  it("goes past the point where the run waited", () => {
    const waited = point(["agent"], undefined, {
      phase: "waiting",
      state: { input: {}, bridge: {} },
    });
    const resumed = [
      point(["finish"], { answer: "yes" }),
      waited,
      point(["approve"], { claim: "C-307" }),
    ];
    expect(
      checkpointWords(
        nativeWhere(resumed, 0, { superstep: 0, phase: "after_superstep", completedNodeIds: [] }),
      ),
    ).toBe("after Approve");
  });
});

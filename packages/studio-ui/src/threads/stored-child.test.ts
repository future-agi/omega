// A grandchild's own saved state, read from the thread's history by namespace (scripted reader; fixture values only).
import { describe, expect, it } from "vitest";
import { storedChildState, storedStep, type HistoryReader } from "./stored-child.js";
import { recordedChildren, withState } from "./recorded-children.js";

const point = (runId: string, state: unknown) => ({ runId, threadId: "t", checkpoint: { id: `c-${runId}`, state } });

describe("a nested run's own saved state", () => {
  it("reads the newest saved point of the asked run at the namespace, paging when needed", async () => {
    const asked: string[] = [];
    const reader: HistoryReader = { send: async <T,>(_method: string, path: string) => {
      asked.push(path);
      return (path.includes("before=") ? { order: "newest_first", items: [point("deep-run", { nodes: { note: 1 }, steps: [{ nodeId: "note", status: "succeeded", output: 1 }] })], before: null }
        : { order: "newest_first", items: [point("other-run", { nodes: {} })], before: "c-other-run" }) as T;
    } };
    const state = await storedChildState(reader, "t", "research:deep", "deep-run");
    expect(asked[0]).toBe("/studio/v1/threads/t/history?checkpointNs=research%3Adeep&limit=100");
    expect(asked[1]).toContain("&before=c-other-run");
    expect(storedStep(state, "note")).toEqual({ nodeId: "note", status: "succeeded", output: 1 });
    expect(await storedChildState({ send: async <T,>() => ({ order: "newest_first", items: [], before: null }) as T }, "t", "a:b", "x")).toBeUndefined();
  });

  it("names each recorded child by its run and namespace, and takes a grandchild's state when it is read", () => {
    const [research] = recordedChildren({ steps: [{ nodeId: "research", superstep: 1, childRuns: [{ runId: "r", status: "succeeded",
      checkpoints: [{ state: { nodes: { echo: 1 }, steps: [{ nodeId: "deep", status: "succeeded", childRuns: [{ runId: "d", status: "succeeded", steps: [{ nodeId: "note", status: "succeeded" }] }] }] } }] }] }] });
    expect(research).toMatchObject({ runId: "r", namespace: "research", values: { nodes: { echo: 1 } } });
    const deep = research!.children[0]!;
    expect(deep).toMatchObject({ runId: "d", namespace: "research:deep", values: undefined, steps: [{ nodeId: "note", word: "Done" }] });
    expect(withState(deep, { nodes: { note: "kept" }, steps: [{ nodeId: "note", status: "succeeded" }] })).toMatchObject({ values: { nodes: { note: "kept" } }, steps: [{ nodeId: "note", word: "Done" }] });
  });
});

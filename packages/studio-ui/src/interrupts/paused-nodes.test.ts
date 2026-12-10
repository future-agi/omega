// The pure reading of a bridged LangGraph pause: which pending breakpoint row a waiting run is paused at (none while a
// person's decision is open beside it), and where it paused, named as the map names its nodes.
import { describe, expect, it } from "vitest";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { bridgedPause, pausedWhere } from "./paused-nodes.js";

const at = (ms: number) => new Date(Date.UTC(2026, 10, 25) + ms).toISOString();
const wait: StudioInterrupt = {
  id: "run-a:wait:cp", runId: "run-a", threadId: "t", entryId: "graph", workflowId: "graph", kind: "wait", nodeId: "agent", label: null,
  key: "cp", checkpointId: "cp", reason: "The graph called interrupt() and waits for the value to resume with.",
  input: { question: "ok?" }, answerSchema: null, breakpoint: null, tool: null, decisions: ["answer"], status: "pending",
  createdAt: at(2000), updatedAt: at(2000), expiresAt: null, resolution: null
};
const pause = (id: string, before: string[], after: string[] = [], ms = 1000, nodeId = "tools"): StudioInterrupt => ({
  ...wait, id, kind: "breakpoint", nodeId, input: null, decisions: ["continue"], reason: "The graph paused.",
  createdAt: at(ms), updatedAt: at(ms), breakpoint: { before, after, nextNodeIds: before }
});

describe("bridgedPause", () => {
  it("finds the oldest pending breakpoint row of a waiting run", () => {
    const older = pause("older", ["a"], [], 500), newer = pause("newer", ["b"], [], 900);
    expect(bridgedPause("waiting", [newer, older])?.id).toBe("older");
  });

  it("finds none for a run that is not waiting", () => {
    expect(bridgedPause("paused", [pause("p", ["a"])])).toBeUndefined();
    expect(bridgedPause("running", [pause("p", ["a"])])).toBeUndefined();
  });

  it("finds none while a decision that is not a breakpoint is open", () => {
    expect(bridgedPause("waiting", [pause("p", ["a"]), wait])).toBeUndefined();
  });

  it("skips a resolved row, a decided row and a row without its lists", () => {
    const decided = { ...pause("decided", ["a"]), resolution: { decision: "continue" as const, reason: null, answer: null, actor: "me", resolvedAt: at(1), receiptId: "r" } };
    expect(bridgedPause("waiting", [{ ...pause("resolved", ["a"]), status: "resolved" }])).toBeUndefined();
    expect(bridgedPause("waiting", [decided])).toBeUndefined();
    expect(bridgedPause("waiting", [{ ...pause("bare", ["a"]), breakpoint: null }])).toBeUndefined();
    expect(bridgedPause("waiting", [])).toBeUndefined();
  });
});

describe("pausedWhere", () => {
  it("reads the before side first, then the after side", () => {
    expect(pausedWhere(pause("p", ["tools"]), undefined)).toEqual({ side: "before", names: "Tools" });
    expect(pausedWhere(pause("p", [], ["a", "b"]), undefined)).toEqual({ side: "after", names: "A, B" });
  });

  it("names the row's own node when both lists are empty", () => {
    expect(pausedWhere(pause("p", [], [], 1000, "draft_reply"), undefined)).toEqual({ side: "after", names: "Draft reply" });
  });

  it("names a nested subgraph node by every segment", () => {
    expect(pausedWhere(pause("p", ["outer:inner:check"]), undefined).names).toBe("Outer › Inner › Check");
  });

  it("names at most five nodes, then how many more", () => {
    expect(pausedWhere(pause("p", ["a", "b", "c", "d", "e", "f", "g"]), undefined).names).toBe("A, B, C, D, E and 2 more");
    expect(pausedWhere(pause("p", ["a", "b", "c", "d", "e"]), undefined).names).toBe("A, B, C, D, E");
  });
});

import { describe, expect, it } from "vitest";
import { savedPointTitle, inputWords } from "./saved-point-title.js";
import { shortValue, checkpointWords, clockTime, editReason, humanNode, newlyCompleted, relativeTime, turnNumbers } from "./history-words.js";

describe("history words", () => {
  it("names nodes in words", () => {
    expect(humanNode("route")).toBe("Route");
    expect(humanNode("fetch_data")).toBe("Fetch data");
    expect(humanNode("call-model")).toBe("Call model");
  });
  it("reads a time as a clock time", () => {
    expect(clockTime(Date.UTC(2026, 0, 1, 15, 36), "UTC")).toBe("3:36 PM");
  });
  it("reads a time as relative to now", () => {
    const now = Date.UTC(2026, 0, 2, 12, 0);
    expect(relativeTime(now - 10_000, now)).toBe("just now");
    expect(relativeTime(now - 5 * 60_000, now)).toBe("5 min ago");
    expect(relativeTime(now - 3 * 3_600_000, now)).toBe("3 hours ago");
    expect(relativeTime(now - 3 * 86_400_000, now)).toBe("3 days ago");
    expect(relativeTime(now + 5000, now)).toBe("just now");
  });
  it("says where a checkpoint sits without step numbers", () => {
    expect(checkpointWords({ superstep: 2, phase: "after_superstep", completedNodeIds: ["route", "pick_tool"] })).toBe("after Route, Pick tool");
    expect(checkpointWords({ superstep: -1, phase: "after_superstep", completedNodeIds: [] })).toBe("at the start");
    expect(checkpointWords({ superstep: 3, phase: "finished", completedNodeIds: [] })).toBe("finished");
    expect(checkpointWords({ superstep: 3, phase: "waiting", completedNodeIds: [] })).toBe("waiting");
    expect(checkpointWords({ superstep: 3, phase: "failed", completedNodeIds: ["a"] })).toBe("failed after A");
    for (const text of [checkpointWords({ superstep: 1, phase: "after_superstep", completedNodeIds: [] })]) expect(text).not.toMatch(/superstep|step \d/i);
  });
  it("numbers turns oldest first", () => {
    expect([...turnNumbers(["c", "c", "b", "a", "a"])]).toEqual([["a", 1], ["b", 2], ["c", 3]]);
  });
  it("gives one short reason where editing is unavailable", () => {
    expect(editReason({ threadBusy: true, phase: "after_superstep", next: ["a"] })).toBe("this thread is still running");
    // A waiting checkpoint's reason follows its run: going, paused here, or ended.
    expect(editReason({ threadBusy: false, phase: "waiting", next: [], runStatus: "running" })).toBe("this run is still going");
    expect(editReason({ threadBusy: false, phase: "waiting", next: [], runStatus: "paused" })).toBe("this run is paused here, so continue it first");
    for (const runStatus of ["succeeded", "failed", "cancelled"]) {
      const reason = editReason({ threadBusy: false, phase: "waiting", next: [], runStatus });
      expect(reason).toBe("the run moved past this pause, so edit the step before it");
      expect(reason).not.toMatch(/still running/);
    }
    expect(editReason({ threadBusy: false, phase: "failed", next: [] })).toBe("edits start from a finished step");
    // A finished checkpoint is not "unfinished": its reason points at the step before it.
    expect(editReason({ threadBusy: false, phase: "finished", next: [] })).toBe("the run ended here, so edit the step before it");
    expect(editReason({ threadBusy: false, phase: "after_superstep", next: [] })).toBe("nothing runs after this step, so there is nothing to edit");
    expect(editReason({ threadBusy: false, phase: "after_superstep", next: ["a"] })).toBe("this page cannot write state right now");
  });
  it("names only the nodes a checkpoint's own step finished", () => {
    expect(newlyCompleted(["input", "route"], ["input"])).toEqual(["route"]);
    expect(newlyCompleted(["input", "route"], undefined)).toEqual(["input", "route"]);
    expect(newlyCompleted(["input", "route"], ["input", "route"])).toEqual(["input", "route"]);
    expect(newlyCompleted(undefined, ["input"])).toBeUndefined();
  });
  it("says a value in a few words", () => {
    expect(shortValue("hello")).toBe("\"hello\"");
    expect(shortValue("x".repeat(80))).toBe(`"${"x".repeat(37)}…"`);
    expect(shortValue(3)).toBe("3");
    expect(shortValue(true)).toBe("true");
    expect(shortValue(null)).toBe("empty");
    expect(shortValue([1, 2])).toBe("2 items");
    expect(shortValue([1])).toBe("1 item");
    expect(shortValue({ a: 1 })).toBe("1 field");
  });
  it("labels a saved point by its step and the key it changed, else the latest key", () => {
    const where = { superstep: 1, phase: "after_superstep", completedNodeIds: ["route"] };
    expect(savedPointTitle({ where, state: { q: "hi", answer: "yes" }, previous: { q: "hi", answer: "" } })).toBe("After Route · answer: \"yes\"");
    expect(savedPointTitle({ where, state: { q: "hi", answer: "yes" }, previous: undefined })).toBe("After Route · answer: \"yes\"");
    expect(savedPointTitle({ where, state: {}, previous: undefined })).toBe("After Route");
    expect(savedPointTitle({ where, state: { q: "hi", runtimeRunId: "r2", stateBarrier: 3 }, previous: { q: "hi", runtimeRunId: "r1", stateBarrier: 2 } })).toBe("After Route · q: \"hi\"");
    expect(savedPointTitle({ where: { superstep: 3, phase: "waiting", completedNodeIds: [] }, state: { n: 0 }, previous: undefined })).toBe("Waiting · n: 0");
    expect(savedPointTitle({ where: { superstep: 0, phase: "after_superstep", completedNodeIds: [] }, state: undefined, previous: undefined })).toBe("Saved");
  });
  it("names a saved point by the input its turn ran with, and never counts a list or record out", () => {
    const where = { superstep: 1, phase: "after_superstep", completedNodeIds: ["research"] };
    expect(savedPointTitle({ where, state: { input: { topic: "llamas", depth: 3 }, nodes: { research: {} } }, previous: { input: { topic: "llamas", depth: 3 } } }))
      .toBe("After Research · topic = llamas, depth = 3");
    expect(savedPointTitle({ where: { superstep: 2, phase: "finished", completedNodeIds: [] }, state: { input: "hi there", steps: [1, 2, 3] }, previous: undefined })).toBe("Finished · \"hi there\"");
    expect(savedPointTitle({ where, state: { steps: [1, 2, 3] }, previous: undefined })).toBe("After Research");
    expect(savedPointTitle({ where, state: { nodes: { a: 1, b: 2 } }, previous: undefined })).toBe("After Research");
    expect(inputWords({ topic: "x".repeat(40), list: [1], nested: { a: 1 }, flag: true, more: 1 })).toBe(`topic = ${"x".repeat(29)}…, flag = true`);
    expect(inputWords({ items: [1] })).toBeUndefined();
    expect(inputWords("  ")).toBeUndefined();
  });
});

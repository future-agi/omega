import { describe, expect, it } from "vitest";
import type { StudioRunView } from "@omega/studio-protocol/client";
import { channelEffect, editableStateNodes, editedSides, nodeOutputEffect, refusedNodeWords, refusedStateNodes } from "./state-edit-words.js";
import { stateNodeChoices } from "./EditStateDrawer.js";

const step = (nodeId: string, kind: string, superstep = 1, status = "succeeded") =>
  ({ nodeId, kind, status, superstep, startedAt: "", endedAt: "", input: null, output: {} }) as unknown as StudioRunView["steps"][number];

describe("what a state edit does to each field, in words", () => {
  it("says a last channel replaces its value", () => {
    expect(channelEffect("last")).toEqual({ effect: "replaces", words: "Replaces the current value." });
  });
  it.each([
    ["append", "Adds to the list: enter a list, and each value in it is appended."],
    ["sum", "Adds to the number"],
    ["merge", "Merges into the object"],
    ["messages", "Adds to the messages"]
  ])("says a %s channel adds, and how", (reducer, words) => {
    expect(channelEffect(reducer).effect).toBe("adds");
    expect(channelEffect(reducer).words).toContain(words);
  });
  it("says a custom reducer decides the value itself, neither add nor replace", () => {
    expect(channelEffect("custom")).toEqual({ effect: "reducer", words: "Goes to the app's own reducer, which decides the new value." });
  });
  it("says a node output key replaces the same key, at the step named", () => {
    const { effect, words } = nodeOutputEffect(2);
    expect(effect).toBe("replaces");
    expect(words).toMatch(/^Replaces the current value\. /);
    expect(words).toContain("at step 2");
    expect(words).toContain("Each field you change replaces");
  });
  it("in the JSON editor it speaks of the keys written, not form fields", () => {
    expect(nodeOutputEffect(2, true).words).toBe("Replaces the current value. Each key you write replaces the same key in this step's output at step 2; keys you leave out stay as they are.");
  });
});

describe("which nodes take a state edit", () => {
  const steps = [step("input", "input", 0), step("draft", "agent"), step("review", "approval"), step("hold", "wait"), step("late", "tool", 2), step("broken", "tool", 1, "failed")];
  it("offers the nodes that finished at the checkpoint's step, without approval and wait nodes", () => {
    expect(editableStateNodes(steps, { superstep: 1 })).toEqual(["draft"]);
    expect(stateNodeChoices(steps, { superstep: 1 } as never)).toEqual(["draft"]);
  });
  it("lists the refused decisions with their kind, once each", () => {
    expect(refusedStateNodes([...steps, step("review", "approval")], { superstep: 1 })).toEqual([{ nodeId: "review", kind: "approval" }, { nodeId: "hold", kind: "wait" }]);
    expect(refusedStateNodes(steps, { superstep: 0 })).toEqual([]);
    expect(refusedStateNodes(steps, undefined)).toEqual([]);
  });
  it("says in one sentence why a decision can't be edited", () => {
    const words = refusedNodeWords({ nodeId: "review", kind: "approval" });
    expect(words).toBe("review is an approval, and a decision can't be edited: replay from the step before it to decide again.");
    expect(words.match(/\./g)).toHaveLength(1);
    expect(refusedNodeWords({ nodeId: "hold", kind: "wait" })).toContain("hold is a wait for input");
  });
});

describe("the sides of an edit", () => {
  it("keeps the edited node's output and the shared state, nothing else", () => {
    const before = { input: { a: 1 }, nodes: { draft: { x: 1 }, other: { y: 1 } }, state: { title: "Old" } };
    const after = { input: { a: 1 }, nodes: { draft: { x: 2 }, other: { y: 1 } }, state: { title: "New" } };
    expect(editedSides(before, after, "draft")).toEqual({
      before: { nodes: { draft: { x: 1 } }, state: { title: "Old" } },
      after: { nodes: { draft: { x: 2 } }, state: { title: "New" } }
    });
  });
  it("leaves out what a side does not hold", () => {
    expect(editedSides({ nodes: {} }, null, "draft")).toEqual({ before: {}, after: {} });
  });
});

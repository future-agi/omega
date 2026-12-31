// What the fork takeover says and sends: an output is editable only where its node finished (after a step, never a
// decision), the patch holds only what changed, and the preview's lines say only what the server's dry run answered.
import { describe, expect, it } from "vitest";
import type { StudioCheckpoint, StudioForkPlan } from "@omega/studio-protocol/client";
import { editability, editPatch, parseEdited, previewLines, refusalWords } from "./fork-words.js";

const FAST = JSON.stringify({ route: "fast" });
const checkpoint = (id: string, superstep: number, phase: StudioCheckpoint["phase"], nodes: Record<string, unknown>): StudioCheckpoint => ({
  id, phase, superstep, createdAt: "t", completedNodeIds: Object.keys(nodes), scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [],
  state: { nodes } as never
});
const steps = [
  checkpoint("c0", 0, "after_superstep", { input: { q: 1 } }),
  checkpoint("c1", 1, "after_superstep", { input: { q: 1 }, route: { content: FAST } }),
  checkpoint("c2", 2, "waiting", { input: { q: 1 }, route: { content: FAST } })
];
const view = { steps: [
  { nodeId: "input", status: "succeeded", superstep: 0 }, { nodeId: "route", status: "succeeded", superstep: 1 },
  { nodeId: "refund", status: "waiting", superstep: 2 }
] } as never;
const plan = (over: Partial<StudioForkPlan>): StudioForkPlan => ({
  kind: "fork", runId: "r", checkpointId: "c1", step: 2, editedNodeIds: ["route"], inheritedNodeIds: ["input", "route"],
  reroute: { removedEdgeIds: [], addedEdgeIds: [] }, frontier: ["slow"], wasFrontier: ["fast"], willRun: ["slow", "final"], nowUnreachable: ["fast"],
  inheritedDecisions: [], droppedDecisions: [], drift: { status: "ok", reason: null, nodeIds: [], acknowledged: false },
  notRewound: ["sandbox files", "outside services", "memory", "model sampling"], ...over
});
const text = (lines: ReturnType<typeof previewLines>) => lines.map((line) => line.pieces.map((piece) => piece.text).join(""));

describe("the fork takeover's words", () => {
  it("names the files that were saved since the turn, where something of the turn is reused", () => {
    const said = (files: readonly string[], over: Partial<StudioForkPlan> = {}) => text(previewLines(plan(over), undefined, files)).filter((line) => line.includes("changed since"));
    expect(said(["tools/price.ts"])).toEqual(["A file changed since this turn: tools/price.ts. What is reused comes from the code before."]);
    expect(said(["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"])).toEqual(["Files changed since this turn: a.ts, b.ts, c.ts and 2 more. What is reused comes from the code before."]);
    expect(said([])).toEqual([]);
    expect(said(["a.ts"], { inheritedNodeIds: [] })).toEqual([]);
  });

  it("an output is editable only at the step its node finished in, after a step, and never a decision's", () => {
    expect(editability(view, steps, 1, { id: "route", kind: "agent" })).toEqual({ kind: "ok", output: { content: FAST } });
    expect(editability(view, steps, 0, { id: "route", kind: "agent" })).toEqual({ kind: "elsewhere", step: 2 });
    expect(editability(view, steps, 2, { id: "route", kind: "agent" })).toEqual({ kind: "not-after-step", step: 2 });
    expect(editability(view, steps, 1, { id: "refund", kind: "approval" })).toEqual({ kind: "decision" });
    expect(editability(view, steps, 1, { id: "slow", kind: "decision" })).toEqual({ kind: "not-finished" });
  });

  it("sends only the changed fields, as JSON Pointers inside the node's output", () => {
    expect(editPatch("route", { content: FAST, keep: 1 }, { content: "x", keep: 1 }))
      .toEqual([{ nodeId: "route", op: "replace", path: "/content", value: "x" }]);
    expect(editPatch("route", { a: 1 }, { a: 1, b: null })).toEqual([{ nodeId: "route", op: "add", path: "/b", value: null }]);
    expect(editPatch("route", "a", "b")).toEqual([{ nodeId: "route", op: "replace", path: "", value: "b" }]);
    expect(editPatch("route", { a: 1 }, { a: 1 })).toEqual([]);
    expect(parseEdited("{")).toHaveProperty("problem");
    expect(parseEdited('{"a":1}')).toEqual({ value: { a: 1 } });
  });

  it("the preview says what the dry run answered: next (was), reused, asked again, what runs, and what is not rewound", () => {
    expect(text(previewLines(plan({})))).toEqual([
      "Next: slow (was fast)", "Reused from this turn: input, route", "No longer runs: fast", "Can run after that: final",
      "Steps that run make their model and tool calls again.", "Not rewound: sandbox files, outside services, memory. Model output may differ."
    ]);
    const replay = previewLines(plan({
      kind: "replay", editedNodeIds: [], frontier: ["refund", "discount"], wasFrontier: ["refund", "discount"], nowUnreachable: [],
      willRun: ["refund", "final"],
      droppedDecisions: [{ nodeId: "refund", bag: "workflowApprovals", key: "refund" }, { nodeId: null, bag: "workflowApprovals", key: "x" }],
      drift: { status: "warn", reason: "Code changed since this turn · 1 node", nodeIds: ["slow"], acknowledged: true }
    }));
    expect(text(replay)).toContain("Next steps are still refund, discount");
    expect(text(replay)).toContain("Asked again: refund (decided after this step)");
    expect(text(replay)).toContain("Can run after that: final");
    expect(replay.find((line) => line.id === "drift")).toMatchObject({ tone: "warn" });
    expect(text(replay)).toContain("slow changed since this turn");
    expect(text(previewLines(plan({ frontier: [], willRun: [] })))[0]).toBe("Nothing runs next: the turn ends at this step.");
    // Named as the map names the steps (calm rule 9: no ids in a default view).
    const label = (id: string) => ({ input: "Input", route: "Route the order", slow: "Slow lane", fast: "Fast lane", final: "Answer" } as Record<string, string>)[id] ?? id;
    expect(text(previewLines(plan({}), label)).slice(0, 4)).toEqual([
      "Next: Slow lane (was Fast lane)", "Reused from this turn: Input, Route the order", "No longer runs: Fast lane", "Can run after that: Answer"
    ]);
  });

  it("names only the frontier as running next; both sides of a branch after it are 'can run', never 'will run'", () => {
    // The router replayed from step 1: the server's willRun is every node route can reach, fast AND slow; it ran route, fast, final.
    const lines = text(previewLines(plan({
      kind: "replay", editedNodeIds: [], inheritedNodeIds: ["input"], frontier: ["route"], wasFrontier: ["route"], nowUnreachable: [],
      willRun: ["route", "fast", "slow", "final"]
    })));
    expect(lines.slice(0, 3)).toEqual(["Next step is still route", "Reused from this turn: input", "Can run after that: fast, slow, final"]);
    expect(lines.filter((line) => /\bwill run\b/i.test(line))).toEqual([]);
    // Nothing after the frontier: no "can run" line, and the frontier's steps still make their calls again.
    expect(text(previewLines(plan({ willRun: ["slow"] })))).not.toContain("Can run after that: ");
    expect(text(previewLines(plan({ willRun: ["slow"] })))).toContain("Steps that run make their model and tool calls again.");
  });

  it("a refusal is said in the page's words, with the step to move to when the server named one", () => {
    expect(refusalWords("patch_out_of_scope", "m", { nodeId: "route", step: 2 }, (id) => ({ route: "Route" })[id] ?? id)).toEqual({ text: "Edit Route at step 2 instead", step: 2, nodeId: "route" });
    expect(refusalWords("patch_forbidden_node_kind", "m", {}).text).toBe("This step's answer can't be edited. Replay from the step before it to answer it again.");
    expect(refusalWords("patch_invalid_pointer", "m", { nodeId: "route" }).text).toBe("That field isn't in `route`'s output.");
    expect(refusalWords("patch_invalid_pointer", "`__proto__` can't be a field of `route`'s output: /__proto__.", { nodeId: "route", reserved: true }).text)
      .toBe("`__proto__` can't be a field of `route`'s output: /__proto__.");
    expect(refusalWords("checkpoint_not_forkable", "Can't fork: node `fast` no longer exists", {}).text).toBe("Can't fork: node `fast` no longer exists");
    expect(refusalWords("storage_unavailable", "disk", {}).text).toBe("Something went wrong: disk");
  });
});

describe("a rerun with other settings, in words", () => {
  it("names the steps the server says run again with the new settings, by their names, and says when none do", () => {
    const names = (id: string) => ({ check: "Check", draft: "Draft" })[id] ?? id;
    const changed = plan({ kind: "replay", editedNodeIds: [], settings: { preset: { id: "p", name: "Careful", version: 2 }, was: null, changedNodeIds: ["check"] } });
    expect(text(previewLines(changed, names))).toContain("Runs again with new settings: Check (setting Careful v2)");
    const none = plan({ kind: "replay", editedNodeIds: [], settings: { preset: null, was: null, changedNodeIds: [] } });
    expect(text(previewLines(none, names))).toContain("Runs with the settings as written; it changes no step that runs again.");
    expect(text(previewLines(plan({}), names)).some((line) => line.includes("settings"))).toBe(false);
  });
});

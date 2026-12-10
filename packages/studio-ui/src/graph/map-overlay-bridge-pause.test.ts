// The canvas mark for a bridged pause: a bridged run is `waiting` with no `view.pause`, so the card is marked from the
// breakpoint lists of its pending interrupt (`pausedAt`). A qualified id marks the drawn node of that id, else its
// nearest drawn ancestor; the root node of the same bare name is never marked for a child's pause.
import { describe, expect, it } from "vitest";
import { runFromView } from "../run/run-model.js";
import { mapOverlay } from "./map-overlay.js";
import { checkpoint, gedge, gnode, graphDoc, runView, step } from "./map-test-runs.js";

const none = { step: undefined, nodeId: undefined };
const waiting = () => runFromView(runView("waiting", [step("input", "input", 0, {})], [checkpoint(0, ["input"], [], ["review"])]));

const drawn = graphDoc(
  [gnode("input", "input"), gnode("check", "tool"), gnode("review", "workflow", { subgraph: { available: true } as never }),
    gnode("review:check", "tool", { parentId: "review", localId: "check", depth: 1 })],
  [gedge("input", "check"), gedge("input", "review")]
);
const collapsed = graphDoc([gnode("input", "input"), gnode("check", "tool"), gnode("review", "workflow")], [gedge("input", "check"), gedge("input", "review")]);
const fan = graphDoc([gnode("input", "input"), gnode("a", "tool"), gnode("b", "tool")], [gedge("input", "a"), gedge("input", "b")]);

describe("the canvas mark for a bridged pause", () => {
  it("U0: a waiting bridged run with no pausedAt marks no card", () => {
    const overlay = mapOverlay({ run: waiting(), graph: drawn, selection: none });
    expect(overlay.pausedBefore).toBeUndefined();
    expect(overlay.pausedAfter).toBeUndefined();
  });

  it("U1: a child's qualified id marks that drawn node and never the root node of the same name", () => {
    const overlay = mapOverlay({ run: waiting(), graph: drawn, selection: none, pausedAt: { before: ["review:check"], after: [], listed: true } });
    expect(overlay.pausedBefore).toEqual(new Set(["review:check"]));
    expect(overlay.pausedAfter).toEqual(new Set());
  });

  it("U2: with the subgraph collapsed the nearest drawn ancestor is marked", () => {
    const overlay = mapOverlay({ run: waiting(), graph: collapsed, selection: none, pausedAt: { before: ["review:check"], after: [], listed: true } });
    expect(overlay.pausedBefore).toEqual(new Set(["review"]));
  });

  it("U3: several pending nodes are all marked, before and after", () => {
    const before = mapOverlay({ run: waiting(), graph: fan, selection: none, pausedAt: { before: ["a", "b"], after: [], listed: true } });
    expect(before.pausedBefore).toEqual(new Set(["a", "b"]));
    const after = mapOverlay({ run: waiting(), graph: fan, selection: none, pausedAt: { before: [], after: ["a", "b"], listed: true } });
    expect(after.pausedAfter).toEqual(new Set(["a", "b"]));
  });

  it("marks nothing for an id with no drawn ancestor, for an earlier moment, or for a run that is not waiting", () => {
    const at = { before: ["zzz:y"], after: [], listed: true };
    expect(mapOverlay({ run: waiting(), graph: fan, selection: none, pausedAt: at }).pausedBefore).toEqual(new Set());
    const done = runFromView(runView("succeeded", [step("input", "input", 0, {})], [checkpoint(0, ["input"], [], ["a"])]));
    expect(mapOverlay({ run: done, graph: fan, selection: none, pausedAt: { before: ["a"], after: [], listed: true } }).pausedBefore).toBeUndefined();
    const later = runFromView(runView("waiting", [step("input", "input", 0, {}), step("a", "tool", 1, {})],
      [checkpoint(0, ["input"], [], ["a"]), checkpoint(1, ["input", "a"], [], ["b"])]));
    expect(mapOverlay({ run: later, graph: fan, selection: { step: 0, nodeId: undefined }, pausedAt: { before: ["a"], after: [], listed: true } }).pausedBefore).toBeUndefined();
  });

  it("U6: a row from an older bridge process (its frame carried no nodes) marks no card, not even the root node of the same name", () => {
    const overlay = mapOverlay({ run: waiting(), graph: drawn, selection: none, pausedAt: { before: ["check"], after: [] } });
    expect(overlay.pausedBefore).toBeUndefined();
    expect(overlay.pausedAfter).toBeUndefined();
    const explicit = mapOverlay({ run: waiting(), graph: drawn, selection: none, pausedAt: { before: ["check"], after: [], listed: false } });
    expect(explicit.pausedBefore).toBeUndefined();
  });
});

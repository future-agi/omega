// The approval a person rejected reads Rejected on the map, never Failed: its card, the outline's words and its
// announcement, and the list that stands in for a map that cannot be drawn. A step that failed for its own reason stays Failed.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { runFromView } from "../run/run-model.js";
import { cardLook } from "./card-look.js";
import { mapOverlay } from "./map-overlay.js";
import { MapList } from "./map-problem.js";
import { Outline, statusAnnouncement } from "./Outline.js";
import { checkpoint, gedge, gnode, graphDoc, runView, step } from "./map-test-runs.js";

const doc = graphDoc([gnode("input", "input"), gnode("refund", "approval"), gnode("settle", "tool")], [gedge("input", "refund"), gedge("refund", "settle")]);
const gate = { failure: "approval_rejected", approvalId: "refund" };
const rejectedRun = () => runFromView(runView("failed", [step("input", "input", 0, {}),
  step("refund", "approval", 1, null, { status: "failed", error: "Approval refund was rejected: too much", metadata: gate })],
  [checkpoint(1, ["input"], [], ["refund"], "failed")]));
const brokenRun = () => runFromView(runView("failed", [step("input", "input", 0, {}),
  step("refund", "approval", 1, null, { status: "failed", error: "boom" })], [checkpoint(1, ["input"], [], ["refund"], "failed")]));
const none = { step: undefined, nodeId: undefined };

describe("a rejected approval on the map", () => {
  it("is named in the overlay only when its step failed because a person rejected it", () => {
    expect(mapOverlay({ run: rejectedRun(), graph: doc, selection: none }).rejected).toEqual(new Set(["refund"]));
    expect(mapOverlay({ run: brokenRun(), graph: doc, selection: none }).rejected).toBeUndefined();
  });

  it("reads Rejected on its card and Failed on a step that failed for its own reason", () => {
    const node = doc.nodes[1]!;
    const data = { node, graph: doc, status: "failed" as const, onXray: () => undefined };
    expect(cardLook({ ...data, rejected: true }).look).toMatchObject({ word: "Rejected", icon: "cross", tone: "error" });
    expect(cardLook(data).look).toMatchObject({ word: "Failed" });
  });

  it("reads Rejected in the outline's words and its announcement", () => {
    const rejected = new Set(["refund"]);
    const text = renderToStaticMarkup(<Outline graph={doc} statuses={{ input: "done", refund: "failed", settle: "not-run" }} rejected={rejected} onSelectNode={() => undefined} />);
    expect(text).toContain("Refund, approval, Rejected");
    expect(text).not.toContain("Failed");
    expect(statusAnnouncement({}, { refund: "failed" }, rejected)).toBe("refund rejected");
    expect(statusAnnouncement({}, { refund: "failed" })).toBe("refund failed");
    expect(statusAnnouncement({}, { refund: "failed" }, rejected, undefined, doc.nodes)).toBe("Refund rejected");
  });

  it("reads Rejected in the list that stands in for a map that cannot be drawn", () => {
    const text = renderToStaticMarkup(<MapList graph={doc} statuses={{ input: "done", refund: "failed", settle: "not-run" }} rejected={new Set(["refund"])} onSelectNode={() => undefined} />);
    expect(text).toContain("Rejected");
    expect(text).not.toContain("Failed");
  });
});

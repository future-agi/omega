// The one side panel follows the URL: node, step (State or Diff) or, before a run, the input.
import { describe, expect, it } from "vitest";
import type { ThreadRoute } from "./routes.js";
import { panelFor, withNode, withoutPanel, withStep, withStepPanel, withTab } from "./selection.js";

const route: ThreadRoute = { kind: "thread", threadId: "t1", runId: "r1", xray: 0 };
const inputs = { hasRun: true, readOnly: false, inputOpen: false, stepCount: 4 };

describe("what the URL selects", () => {
  it("opens the node panel for a node, the step panel for a step tab, and the input before a run", () => {
    expect(panelFor(withNode(route, "route"), inputs)).toEqual({ kind: "node", nodeId: "route" });
    expect(panelFor(withStepPanel(route, 1), inputs)).toEqual({ kind: "step", index: 1 });
    expect(panelFor({ ...route, tab: "diff" }, inputs)).toEqual({ kind: "step", index: 3 });
    expect(panelFor(route, inputs)).toBeUndefined();
    expect(panelFor({ ...route, runId: undefined }, { ...inputs, hasRun: false, inputOpen: true })).toEqual({ kind: "input" });
    expect(panelFor({ ...route, runId: undefined }, { ...inputs, hasRun: false, inputOpen: true, readOnly: true })).toBeUndefined();
  });

  it("keeps the chosen tab of each panel and the step when a panel closes", () => {
    const diff = withTab(withStepPanel(route, 1), "diff");
    expect(withStepPanel(diff, 2)).toMatchObject({ step: 3, tab: "diff", nodeId: undefined });
    expect(withNode(diff, "route")).toMatchObject({ step: 2, nodeId: "route", tab: undefined });
    expect(withNode(withTab(withNode(route, "a"), "input"), "b")).toMatchObject({ nodeId: "b", tab: "input" });
    expect(withStep(withNode(route, "a"), 0)).toMatchObject({ step: 1, nodeId: "a" });
    expect(withoutPanel(diff)).toMatchObject({ step: 2, nodeId: undefined, tab: undefined });
  });
});

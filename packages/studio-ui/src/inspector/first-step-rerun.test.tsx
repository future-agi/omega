import { Children, cloneElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCheckpoint, StudioGraphDocument, StudioRunView } from "@omega/studio-protocol/client";
import { gnode } from "../graph/map-test-runs.js";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { runFromView } from "../run/run-model.js";
import { StepView, type StepViewProps } from "./StepView.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection: { info: { capabilities: [] } } }) }));
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: () => undefined }));
vi.mock("../drift/useRunDrift.js", () => ({ useRunDrift: () => undefined }));
vi.mock("../datasets/AddToDataset.js", () => ({ AddToDataset: () => null }));
vi.mock("../presets/NodeGear.js", () => ({ NodeGear: () => null, useHasNodeGear: () => false }));
vi.mock("./open-call.js", () => ({ usePendingCall: () => 0, takeOpenCall: () => undefined }));

const at = "2026-01-01T00:00:00Z";
const checkpoint = (superstep: number, nextNodeIds: readonly string[]): StudioCheckpoint => ({
  id: `checkpoint-${superstep}`, phase: "after_superstep", superstep, createdAt: at,
  completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds, state: {}
});
const step = (nodeId: string, superstep: number): StudioRunView["steps"][number] => ({
  nodeId, kind: "decision", status: "succeeded", superstep, input: null, output: "Done", startedAt: at, endedAt: at
});
const graph: StudioGraphDocument = {
  protocol: "studio-graph/1", entryId: "support", kind: "workflow", static: true, workflowId: "workflow", name: "Support",
  fingerprint: "sha256:graph", entryNodeIds: ["first", "parallel"], outputNodeId: "later", xray: { requested: 1, available: 1 },
  nodes: [gnode("first", "decision"), gnode("parallel", "decision"), gnode("later", "decision"),
    gnode("parent:child", "decision", { parentId: "parent", localId: "child", depth: 1 })], edges: [], issues: []
};
const view: StudioRunView = {
  id: "selected-run", workflowId: "workflow", traceId: "trace", status: "succeeded", createdAt: at, updatedAt: at,
  startedAt: at, endedAt: at, output: "Done", supersteps: 3, threadId: null, entryId: "support",
  checkpoints: [checkpoint(0, ["later"]), checkpoint(1, ["first"]), checkpoint(2, [])],
  steps: [step("first", 0), step("parallel", 0), step("parent:child", 0), step("later", 1), step("first", 2)]
};
const runAgain = vi.fn((runId: string): void => { void runId; });
const openFork = vi.fn((index: number, nodeId: string | undefined): void => { void index; void nodeId; });
let host: ActionHost | undefined;
let props: StepViewProps & { readonly runAgain?: ((runId: string) => void) | undefined };
function visibleTree(tree: ReactNode): ReactNode {
  return Children.map(tree, (child) => {
    if (!isValidElement<{ children?: ReactNode; hidden?: boolean }>(child)) return child;
    return child.props.hidden ? null : cloneElement(child, undefined, visibleTree(child.props.children));
  });
}
function mount(): ActionHost {
  host = new ActionHost(() => <StepView {...props} />);
  return host;
}
const visible = () => visibleTree(host!.tree);
const html = () => renderToStaticMarkup(visible());
beforeEach(() => {
  runAgain.mockClear(); openFork.mockClear();
  vi.stubGlobal("document", new EventTarget());
  props = {
    run: runFromView(view), graph, nodeId: "first", stepIndex: 0, entryId: "support", readOnly: false,
    route: { kind: "entry", entryId: "support", runId: "another-run", xray: 1 },
    where: "Step 1", close: () => undefined, openFork, runAgain
  };
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("running a turn again from its first step", () => {
  it("offers the whole-turn action only inside the menu and runs the selected run once", () => {
    const page = mount();
    expect(controls(visible(), "step-run-again")).toHaveLength(0);
    click(page, "step-menu");
    expect(controls(visible(), "step-run-again")).toHaveLength(1);
    expect(html()).toMatch(/<button[^>]*role="menuitem"[^>]*data-testid="step-run-again"/);
    expect(html()).toContain("Run again from the beginning");
    expect(controls(visible(), "node-fork-replay")).toHaveLength(0);
    click(page, "step-run-again");
    expect(runAgain).toHaveBeenCalledExactlyOnceWith("selected-run");
    expect(openFork).not.toHaveBeenCalled();
  });

  it("explains stored input, every entry node and repeated side effects beside the action", () => {
    click(mount(), "step-menu");
    expect(html()).toContain('aria-describedby="step-run-again-description"');
    const description = html().match(/<p[^>]*id="step-run-again-description"[^>]*>([\s\S]*?)<\/p>/)?.[1];
    expect(description).toMatch(/whole turn.*stored input/i);
    expect(description).toMatch(/every entry node/i);
    expect(description).toMatch(/side effects.*again/i);
    expect(description).toMatch(/not just this step/i);
  });

  it("offers the same whole-turn action from another parallel entry node", () => {
    props = { ...props, nodeId: "parallel" };
    click(mount(), "step-menu");
    expect(controls(visible(), "step-run-again")).toHaveLength(1);
    click(host!, "step-run-again");
    expect(runAgain).toHaveBeenCalledExactlyOnceWith("selected-run");
  });

  it.each([
    { label: "a later step", nodeId: "later", stepIndex: 1, replayIndex: 0 },
    { label: "a loop's second visit", nodeId: "first", stepIndex: 2, replayIndex: 1 },
    { label: "a loop's newest visit", nodeId: "first", stepIndex: undefined, replayIndex: 1 }
  ])("keeps Replay from here for $label", ({ nodeId, stepIndex, replayIndex }) => {
    props = { ...props, nodeId, stepIndex };
    click(mount(), "step-menu");
    expect(controls(visible(), "step-run-again")).toHaveLength(0);
    expect(controls(visible(), "node-fork-replay")).toHaveLength(1);
    expect(html()).not.toContain("Run again from the beginning");
    click(host!, "node-fork-replay");
    expect(openFork).toHaveBeenCalledExactlyOnceWith(replayIndex, undefined);
    expect(runAgain).not.toHaveBeenCalled();
  });

  it("offers no whole-turn rerun from a nested node", () => {
    props = { ...props, nodeId: "parent:child" };
    click(mount(), "step-menu");
    expect(controls(visible(), "step-run-again")).toHaveLength(0);
    expect(controls(visible(), "node-fork-replay")).toHaveLength(0);
  });

  it("does not infer top-level membership from an inherited parent field", () => {
    const { parentId, ...fields } = graph.nodes[0]!;
    const inherited = Object.assign(Object.create({ parentId }) as object, fields) as StudioGraphDocument["nodes"][number];
    props = { ...props, graph: { ...graph, nodes: [inherited] } };
    click(mount(), "step-menu");
    expect(controls(visible(), "step-run-again")).toHaveLength(0);
  });

  it.each(["read-only", "cannot-run", "running", "starting", "queued"] as const)("offers neither rerun action while %s", (state) => {
    props = state === "read-only" ? { ...props, readOnly: true }
      : state === "cannot-run" ? { ...props, runAgain: undefined, openFork: undefined }
        : { ...props, run: { ...runFromView(view), status: state } };
    click(mount(), "step-menu");
    expect(controls(visible(), "step-run-again")).toHaveLength(0);
    expect(controls(visible(), "node-fork-replay")).toHaveLength(0);
    props = { ...props, nodeId: "later", stepIndex: 1 };
    host!.render();
    expect(controls(visible(), "step-run-again")).toHaveLength(0);
    expect(controls(visible(), "node-fork-replay")).toHaveLength(0);
    expect(runAgain).not.toHaveBeenCalled();
    expect(openFork).not.toHaveBeenCalled();
  });

  it("uses the newly selected run after the step view is reused", () => {
    click(mount(), "step-menu");
    props = { ...props, run: runFromView({ ...view, id: "new-selection" }) };
    host!.render();
    click(host!, "step-run-again");
    expect(runAgain).toHaveBeenCalledExactlyOnceWith("new-selection");
  });
});

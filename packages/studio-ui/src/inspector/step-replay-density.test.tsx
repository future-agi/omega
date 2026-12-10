import { Children, cloneElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCheckpoint, StudioRunView } from "@omega/studio-protocol/client";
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

const at = "2026-11-16T00:00:00Z";
const checkpoint = (superstep: number): StudioCheckpoint => ({
  id: `checkpoint-${superstep}`, phase: "after_superstep", superstep, createdAt: at,
  completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: superstep === 0 ? ["route"] : [], state: {}
});
const view: StudioRunView = { id: "run", workflowId: "workflow", traceId: "trace", status: "succeeded", createdAt: at,
  updatedAt: at, startedAt: at, endedAt: at, output: "Done", supersteps: 2, threadId: null, entryId: "support",
  checkpoints: [checkpoint(0), checkpoint(1)], steps: [
    { nodeId: "route", kind: "decision", status: "succeeded", superstep: 1, input: null, output: "Done", startedAt: at, endedAt: at }
  ] };
const fork = vi.fn<(index: number, nodeId: string | undefined) => void>();
let host: ActionHost | undefined;
let props: StepViewProps;
// Node-only check of the native hidden subtree, not a replacement for Chromium's density() counter.
function visibleTree(tree: ReactNode): ReactNode {
  return Children.map(tree, (child) => {
    if (!isValidElement<{ children?: ReactNode; hidden?: boolean }>(child)) return child;
    return child.props.hidden ? null : cloneElement(child, undefined, visibleTree(child.props.children));
  });
}
beforeEach(() => {
  fork.mockReset();
  vi.stubGlobal("document", new EventTarget());
  props = { run: runFromView(view), graph: undefined, nodeId: "route", stepIndex: 1, entryId: "support", readOnly: false,
    where: "Step 2", close: () => undefined, openFork: fork };
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("the step's replay action", () => {
  it("folds Replay from here into the existing menu without removing Edit output and continue", () => {
    host = new ActionHost(() => <StepView {...props} />);
    expect(controls(visibleTree(host.tree), "node-replay-visible")).toHaveLength(1);
    expect(controls(visibleTree(host.tree), "node-fork-edit")).toHaveLength(1);
    expect(controls(host.tree, "step-menu")).toHaveLength(1);
    click(host, "step-menu");
    expect(controls(visibleTree(host.tree), "node-fork-replay")).toHaveLength(1);
    expect(renderToStaticMarkup(host.tree)).toMatch(/<button[^>]*role="menuitem"[^>]*data-testid="node-fork-replay"/);
    click(host, "node-fork-replay");
    expect(fork).toHaveBeenCalledExactlyOnceWith(0, undefined);
  });

  it("keeps replay unavailable when the step is read-only", () => {
    props = { ...props, readOnly: true };
    host = new ActionHost(() => <StepView {...props} />);
    click(host, "step-menu");
    expect(controls(visibleTree(host.tree), "node-fork-replay")).toHaveLength(0);
    expect(controls(visibleTree(host.tree), "node-fork-edit")).toHaveLength(0);
  });
});

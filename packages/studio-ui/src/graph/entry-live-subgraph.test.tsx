import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
// The map as EntryView draws it: Canvas, loaded as a chunk of its own.
import { Canvas, EntryView } from "../app/EntryView.js";
import { applyRunEvent, startingRun, type RunModel } from "../run/run-model.js";
import { NODE_STATUS_LOOK } from "../run/status.js";
import { StoryColumn, type StoryColumnProps } from "../story/StoryColumn.js";
import type { CanvasProps } from "./Canvas.js";
import { applySubgraphFrame, type LiveSubgraphs } from "./live-subgraph.js";
import { gnode, graphDoc } from "./map-test-runs.js";

type Pending = Pick<StudioInterrupt, "id" | "runId" | "kind" | "status" | "nodeId">;
const h = vi.hoisted(() => ({
  connection: { api: {}, info: { capabilities: [] } }, graph: undefined as unknown,
  model: undefined as RunModel | undefined, pending: [] as Pending[], live: [] as LiveSubgraphs,
  follow: vi.fn<(model: RunModel | undefined, opened: boolean) => LiveSubgraphs>()
}));
vi.mock("../app/hooks.js", async (original) => ({
  ...(await original<typeof import("../app/hooks.js")>()), useMediaQuery: () => true,
  useLoad: (key: string) => key.startsWith("graph:") ? { state: "ready", value: h.graph } : { state: "loading" }
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...(await original<typeof import("../connection/ConnectionProvider.js")>()),
  useConnection: () => ({ connection: h.connection, epoch: 0, gate: { kind: "ready" } }), useLive: () => true
}));
vi.mock("../changes/ProjectProvider.js", async (original) => ({
  ...(await original<typeof import("../changes/ProjectProvider.js")>()),
  useProject: () => ({ project: { threads: {}, runs: {} }, pending: h.pending, removedRuns: new Set() })
}));
vi.mock("../drift/DevEvents.js", async (original) => ({ ...(await original<typeof import("../drift/DevEvents.js")>()), useDevState: () => ({ generation: 1 }) }));
vi.mock("../run/useRun.js", () => ({ ACTION_SETTLE_MS: 3_000, useRun: () => ({ model: h.model, gone: undefined }) }));
vi.mock("./useLiveSubgraphs.js", () => ({ useLiveSubgraphs: h.follow }));
vi.mock("../presets/usePresets.js", () => ({ usePresets: () => ({ chosen: null }) }));
vi.mock("../editor/node-editors.js", () => ({ useNodeEditors: () => ({ editor: () => undefined, actions: {}, menu: () => undefined }) }));
vi.mock("../add-model/useEntryModel.js", () => ({ useEntryModel: () => undefined }));
vi.mock("../add-model/useModelGate.js", () => ({ useModelGateContext: () => ({}) }));
vi.mock("../fork/plan-preview.js", async (original) => ({ ...(await original<typeof import("../fork/plan-preview.js")>()), usePlanPreview: () => undefined }));
vi.mock("./map-overlay.js", async (original) => ({ ...(await original<typeof import("./map-overlay.js")>()), useMapOverlay: () => ({ taken: new Set() }) }));
vi.mock("../app/useShownTotals.js", () => ({ useShownTotals: () => undefined }));
vi.mock("../app/workspace-actions.js", async (original) => ({
  ...(await original<typeof import("../app/workspace-actions.js")>()), useWorkspaceActions: () => ({ actions: [], sheet: null })
}));
vi.mock("../app/run-drawer.js", async (original) => ({
  ...(await original<typeof import("../app/run-drawer.js")>()), useRunDrawer: () => ({ open: undefined, close() {}, openDrawer() {} })
}));

const parent = gnode("parent", "workflow", { subgraph: {
  workflowId: "child", name: "Child", mode: "workflow", expanded: true, nodeCount: 1, edgeCount: 0, totalNodeCount: 1,
  entryNodeIds: ["parent:work"], outputNodeId: "parent:work"
} });
const child = gnode("parent:work", "tool", { parentId: parent.id, depth: 1, localId: "work" });
function elements(tree: ReactNode): ReactElement[] {
  return Children.toArray(tree).flatMap((child) => isValidElement<{ children?: ReactNode }>(child) ? [child, ...elements(child.props.children)] : []);
}
function propsOf<P>(tree: ReactNode, type: unknown): P {
  const found = elements(tree).find((element) => element.type === type);
  expect(found).toBeDefined();
  return found!.props as P;
}
function screen(): ReactElement {
  let tree: ReactElement | undefined;
  function Probe(): null {
    tree = EntryView({
      route: { kind: "entry", entryId: "entry", runId: "parent-run", focusId: parent.id, xray: 1 },
      entryId: "entry", navigate: vi.fn(), theme: "light", onThreadChange() {}
    });
    return null;
  }
  renderToStaticMarkup(<Probe />);
  return tree!;
}
function receive(kind: string): void {
  h.live = applySubgraphFrame(h.live, { event: "studio.subgraph", data: JSON.stringify({ kind: "studio.subgraph", metadata: {
    ns: [parent.id], event: { kind, workflowRunId: "child-run", nodeId: "work", superstep: 0 }
  } }) });
}

beforeEach(() => {
  h.graph = { ...graphDoc([parent, child, gnode("sibling", "tool")], []), xray: { requested: 1, available: 1 } };
  h.model = applyRunEvent(startingRun("parent-run"), { kind: "step.started", nodeId: parent.id, superstep: 0 });
  h.pending = [];
  h.live = [];
  // This is an EntryView wiring test: the real reducer is used, while the hook's subscription gate is observed.
  h.follow.mockReset().mockImplementation((model, opened) => opened && model?.status === "running" ? h.live : []);
});

describe("opened child during a sibling tool approval", () => {
  it("keeps following the execution model while the shown model waits, so child Running becomes Done", () => {
    receive("workflow.step.started");
    expect(propsOf<CanvasProps>(screen(), Canvas).overlay?.statuses?.[child.id]).toBe("running");
    h.pending = [{ id: "approval", runId: "parent-run", nodeId: "sibling", kind: "tool", status: "pending" }];
    let tree = screen();
    const shown = propsOf<StoryColumnProps>(tree, StoryColumn).live;
    expect(shown?.status).toBe("waiting");
    expect(shown?.nodes.sibling).toBe("waiting");
    expect(h.follow).toHaveBeenLastCalledWith(h.model, true);
    expect(propsOf<CanvasProps>(tree, Canvas).overlay?.statuses?.[child.id]).toBe("running");
    receive("workflow.step.finished");
    tree = screen();
    const status = propsOf<CanvasProps>(tree, Canvas).overlay?.statuses?.[child.id];
    expect(status).toBe("done");
    expect(NODE_STATUS_LOOK[status!].word).toBe("Done");
    expect(propsOf<StoryColumnProps>(tree, StoryColumn).live?.status).toBe("waiting");
    expect(h.model?.status).toBe("running");
  });
});

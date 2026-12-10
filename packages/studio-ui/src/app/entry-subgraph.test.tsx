import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioGraphDocument } from "@omega/studio-protocol/client";
import { BreakpointsScope } from "../breakpoints/Breakpoints.js";
import type { CanvasProps } from "../graph/Canvas.js";
import { GraphBreadcrumbs } from "../graph/GraphBreadcrumbs.js";
import { Outline, type OutlineProps } from "../graph/Outline.js";
import type { CanvasOverlay } from "../graph/flow.js";
import { gnode, graphDoc } from "../graph/map-test-runs.js";
import { parseRoute, routeHash, type GraphRoute } from "../router/routes.js";
import { StoryColumn, type StoryColumnProps } from "../story/StoryColumn.js";
// The map as EntryView draws it: Canvas, loaded as a chunk of its own.
import { Canvas, EntryView } from "./EntryView.js";

const h = vi.hoisted(() => ({
  connection: { api: {}, info: { capabilities: [] } }, graph: undefined as unknown, overlay: undefined as unknown,
  reads: [] as Array<[string, number]>, loadGraph: undefined as ((api: unknown) => Promise<StudioGraphDocument>) | undefined
}));
vi.mock("./hooks.js", async (original) => ({
  ...(await original<typeof import("./hooks.js")>()), useMediaQuery: () => true,
  useLoad: (key: string, request: (api: unknown) => unknown) => {
    if (key.startsWith("graph:")) {
      h.loadGraph = request as typeof h.loadGraph;
      request({ entryGraph: (id: string, depth: number) => { h.reads.push([id, depth]); return Promise.resolve(h.graph); } });
      return { state: "ready", value: h.graph };
    }
    return { state: "loading" };
  }
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...(await original<typeof import("../connection/ConnectionProvider.js")>()),
  useConnection: () => ({ connection: h.connection, epoch: 0, gate: { kind: "ready" } }), useLive: () => true
}));
vi.mock("../changes/ProjectProvider.js", async (original) => ({
  ...(await original<typeof import("../changes/ProjectProvider.js")>()),
  useProject: () => ({ project: { threads: {}, runs: {} }, pending: [], removedRuns: new Set() })
}));
vi.mock("../drift/DevEvents.js", async (original) => ({ ...(await original<typeof import("../drift/DevEvents.js")>()), useDevState: () => ({ generation: 1 }) }));
vi.mock("../run/useRun.js", () => ({ ACTION_SETTLE_MS: 3_000, useRun: () => ({ model: undefined, gone: undefined }) }));
vi.mock("../presets/usePresets.js", () => ({ usePresets: () => ({ chosen: null }) }));
vi.mock("../editor/node-editors.js", () => ({ useNodeEditors: () => ({ editor: () => undefined, actions: {}, menu: () => undefined }) }));
vi.mock("../add-model/useEntryModel.js", () => ({ useEntryModel: () => undefined }));
vi.mock("../add-model/useModelGate.js", () => ({ useModelGateContext: () => ({}) }));
vi.mock("../fork/plan-preview.js", async (original) => ({ ...(await original<typeof import("../fork/plan-preview.js")>()), usePlanPreview: () => undefined }));
vi.mock("../graph/map-overlay.js", async (original) => ({ ...(await original<typeof import("../graph/map-overlay.js")>()), useMapOverlay: () => h.overlay }));
vi.mock("./useShownTotals.js", () => ({ useShownTotals: () => undefined }));
vi.mock("./workspace-actions.js", async (original) => ({
  ...(await original<typeof import("./workspace-actions.js")>()), useWorkspaceActions: () => ({ actions: [], sheet: null })
}));
vi.mock("./run-drawer.js", async (original) => ({
  ...(await original<typeof import("./run-drawer.js")>()), useRunDrawer: () => ({ open: undefined, close() {}, openDrawer() {} })
}));

const parent = gnode("parent", "workflow", { subgraph: {
  workflowId: "child", name: "Child", mode: "workflow", expanded: true, nodeCount: 1, edgeCount: 0, totalNodeCount: 1,
  entryNodeIds: ["parent:agent"], outputNodeId: "parent:agent"
} });
const child = gnode("parent:agent", "agent", { parentId: parent.id, depth: 1, localId: "agent" });
const graph: StudioGraphDocument = { ...graphDoc([parent, child, gnode("sibling", "tool")], []), xray: { requested: 1, available: 1 } };
const base: GraphRoute = { kind: "thread", threadId: "thread", runId: "parent-run", step: 3, nodeId: "parent", tab: "about", xray: 0 };
function elements(tree: ReactNode): ReactElement[] {
  return Children.toArray(tree).flatMap((child) => isValidElement<{ children?: ReactNode }>(child) ? [child, ...elements(child.props.children)] : []);
}
function elementOf<P>(tree: ReactNode, type: unknown): ReactElement<P> {
  const found = elements(tree).find((element) => element.type === type);
  expect(found).toBeDefined();
  return found as ReactElement<P>;
}
function screen(route: GraphRoute, navigate = vi.fn()): ReactElement {
  let tree: ReactElement | undefined;
  function Probe(): null {
    tree = EntryView({ route, entryId: "entry", navigate, theme: "light", onThreadChange() {} });
    return null;
  }
  renderToStaticMarkup(<Probe />);
  return tree!;
}

beforeEach(() => {
  h.graph = graph;
  h.reads = [];
  h.overlay = {
    statuses: { parent: "done", "parent:agent": "running" }, taken: new Set(["edge"]), selectedNodeId: "parent",
    runId: "parent-run", cards: new Map([[child.id, { time: "9 s", wait: "4 s" }]]), repeats: new Map([[child.id, 3]]),
    edited: new Set([child.id]), inherited: new Set([child.id]), earlierAt: "step 3 of 4"
  } satisfies CanvasOverlay;
});

describe("workspace subgraph focus", () => {
  it("Open writes a distinct focus and requests node depth plus one through the existing graph read", () => {
    const navigate = vi.fn();
    h.graph = { ...graph, xray: { requested: 0, available: 1 } };
    const initial = screen(base, navigate);
    const canvas = elementOf<CanvasProps>(initial, Canvas);
    expect(canvas.props.onOpenSubgraph).toBeTypeOf("function");
    canvas.props.onOpenSubgraph!(parent);
    const next = { ...base, focusId: parent.id, xray: 1 };
    expect(navigate).toHaveBeenCalledExactlyOnceWith(next);
    h.graph = graph;
    const opened = screen(parseRoute(routeHash(next)) as GraphRoute);
    expect(h.reads.at(-1)).toEqual(["entry", 1]);
    expect(elementOf<CanvasProps>(opened, Canvas).props.graph.nodes.map((node) => node.id)).toEqual([child.id]);
    expect(elementOf<CanvasProps>(opened, Canvas).key).not.toBe(canvas.key);
  });

  it.each(["failed", "changed", "empty", "available"] as const)("keeps the root map when child pause-point information is %s", async (result) => {
    const root = { ...graph, nodes: [parent], xray: { requested: 0, available: 1 } };
    h.graph = root;
    screen(base);
    const entryGraph = vi.fn(async (_id: string, depth: number) => {
      if (!depth) return root;
      if (result === "failed") throw new Error("child graph unavailable");
      if (result === "changed") return { ...graph, fingerprint: "other revision" };
      return result === "empty" ? { ...graph, nodes: [parent] } : graph;
    });
    h.graph = await h.loadGraph!({ entryGraph });
    expect(entryGraph.mock.calls).toEqual([["entry", 0], ["entry", 1]]);
    const tree = screen(base);
    expect(elementOf<CanvasProps>(tree, Canvas).props.graph.nodes.map(node => node.id)).toEqual([parent.id]);
    const { rules } = elementOf<Parameters<typeof BreakpointsScope>[0]>(tree, BreakpointsScope).props.value;
    expect(rules.onGraph(parent.id)).toBe(true);
    expect(rules.onGraph(child.id)).toBe(result === "available");
    expect(elements(tree).some(el => el.props.children === "Only root pause points apply until the child graph can be read.")).toBe(result === "failed" || result === "changed");
  });

  it("reads the child pause-point graph alongside the map, once per entry revision", async () => {
    const root = { ...graph, nodes: [parent], xray: { requested: 0, available: 1 } };
    const views: Array<(doc: StudioGraphDocument) => void> = [];
    const entryGraph = vi.fn((_id: string, depth: number) => depth === 0
      ? new Promise<StudioGraphDocument>((resolve) => { views.push(resolve); }) : Promise.resolve(graph));
    const api = { entryGraph };
    screen(base);
    const first = h.loadGraph!(api);
    expect(entryGraph.mock.calls).toEqual([["entry", 0], ["entry", 1]]);
    views.shift()!(root);
    expect(Object.hasOwn(await first, "breakpointDeclaration")).toBe(true);
    const again = h.loadGraph!(api);
    views.shift()!(root);
    expect(Object.hasOwn(await again, "breakpointDeclaration")).toBe(true);
    expect(entryGraph.mock.calls).toEqual([["entry", 0], ["entry", 1], ["entry", 0]]);
  });

  it("keeps a child view's graph as the pause-point graph when the map returns to the root", async () => {
    const root = { ...graph, nodes: [parent], xray: { requested: 0, available: 1 } };
    const entryGraph = vi.fn(async (_id: string, depth: number) => depth === 0 ? root : graph);
    const api = { entryGraph };
    screen({ ...base, focusId: parent.id, xray: 1 });
    await h.loadGraph!(api);
    screen(base);
    const back = await h.loadGraph!(api);
    expect(entryGraph.mock.calls).toEqual([["entry", 1], ["entry", 0]]);
    expect(Object.hasOwn(back, "childBreakpointsUnavailable")).toBe(false);
    expect(Object.hasOwn(back, "breakpointDeclaration")).toBe(true);
  });

  it("child canvas and outline never borrow parent status, timing, repeats or handoff scope", () => {
    const tree = screen({ ...base, focusId: parent.id, xray: 1 });
    const canvas = elementOf<CanvasProps>(tree, Canvas).props;
    expect(canvas.overlay).toEqual({ statuses: undefined, taken: new Set(), selectedNodeId: base.nodeId });
    expect(canvas.focusId).toBe(parent.id);
    expect(canvas.mode).toBe("aggregated");
    const outline = elementOf<OutlineProps>(tree, Outline).props;
    expect(outline.graph).toBe(canvas.graph);
    expect(outline.statuses).toBeUndefined();
    expect(elementOf<StoryColumnProps>(tree, StoryColumn).props.graph).toBe(graph);
    const note = elements(tree).find((element) => element.props.children === "Declared child graph; child run status is not available in this view.");
    expect(note).toBeDefined();
  });

  it("a Root breadcrumb and a restored history hash keep the enclosing run and step", () => {
    const focused = { ...base, focusId: parent.id, xray: 1 };
    const tree = screen(focused);
    const crumbs = elementOf<Parameters<typeof GraphBreadcrumbs>[0]>(tree, GraphBreadcrumbs);
    const markup = renderToStaticMarkup(crumbs);
    const root = /href="([^"]+)"/.exec(markup)![1]!.replace(/&amp;/g, "&");
    expect(parseRoute(root)).toEqual(base);
    h.graph = { ...graph, xray: { requested: 0, available: 1 } };
    expect(elementOf<CanvasProps>(screen(parseRoute(root) as GraphRoute), Canvas).props.overlay).toBe(h.overlay);
    h.graph = graph;
    expect(elementOf<CanvasProps>(screen(parseRoute(routeHash(focused)) as GraphRoute), Canvas).props.focusId).toBe(parent.id);
  });

  it("waits for the requested xray document instead of flashing an empty child graph", () => {
    h.graph = { ...graph, nodes: [parent], xray: { requested: 0, available: 1 } };
    const tree = screen({ ...base, focusId: parent.id, xray: 1 });
    expect(elements(tree).some((element) => element.type === Canvas)).toBe(false);
    expect(elements(tree).some((element) => element.props.children === "Loading the map…")).toBe(true);
  });

  it("changing the shown run retains the graph focus and xray depth", () => {
    const navigate = vi.fn();
    const tree = screen({ ...base, focusId: parent.id, xray: 1 }, navigate);
    elementOf<StoryColumnProps>(tree, StoryColumn).props.onShowRun("another-run");
    expect(navigate).toHaveBeenCalledExactlyOnceWith({ kind: "thread", threadId: base.threadId, runId: "another-run", xray: 1, focusId: parent.id });
  });

  it("stale focus offers Root with a calm message instead of displaying unrelated nodes", () => {
    const tree = screen({ ...base, focusId: "deleted", xray: 1 });
    expect(elements(tree).some((element) => element.type === Canvas)).toBe(false);
    expect(elementOf(tree, GraphBreadcrumbs)).toBeDefined();
    expect(elements(tree).some((element) => element.props.children === "This child graph is no longer available. Choose Whole graph to return to the graph.")).toBe(true);
  });
});

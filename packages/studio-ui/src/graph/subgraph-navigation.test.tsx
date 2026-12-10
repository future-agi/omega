import { Children, isValidElement, type MouseEvent, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ReactFlowProvider, type NodeProps } from "@xyflow/react";
import { describe, expect, it, vi } from "vitest";
import type { StudioGraphNode } from "@omega/studio-protocol/client";
import { parseRoute, routeHash, type GraphRoute } from "../router/routes.js";
import { GraphBreadcrumbs } from "./GraphBreadcrumbs.js";
import { StudioGroupCard, StudioNodeCard } from "./NodeCard.js";
import { flowNodes, type StudioFlowNode } from "./flow.js";
import { layoutGraph } from "./layout.js";
import { gedge, gnode, graphDoc } from "./map-test-runs.js";
import { subgraphView } from "./subgraph-view.js";

const parent = gnode("research:root", "workflow", { label: "Research", subgraph: {
  workflowId: "child", name: "Child", mode: "workflow", expanded: true, nodeCount: 1, edgeCount: 0, totalNodeCount: 2,
  entryNodeIds: ["research:root:deep:local"], outputNodeId: null
} });
const nested = gnode("research:root:deep:local", "workflow", { parentId: parent.id, depth: 1, localId: "deep:local", label: "Deep child",
  subgraph: { ...parent.subgraph!, expanded: false, entryNodeIds: [], totalNodeCount: 1 } });
const graph = { ...graphDoc([parent, nested], []), xray: { requested: 1, available: 2 } };
// A bridged LangGraph node that wraps a compiled subgraph: kind "node", shown collapsed.
const bridge = gnode("research", "node", { label: "Research", subgraph: {
  workflowId: "research", name: "Research", mode: "workflow", expanded: false, nodeCount: 3, edgeCount: 2, totalNodeCount: 3,
  entryNodeIds: ["research:__start__"], outputNodeId: "research:__end__"
} });
const route: GraphRoute = { kind: "thread", threadId: "t", runId: "r", step: 3, nodeId: "selected", tab: "about", xray: 2, focusId: nested.id };

type Button = ReactElement<{ "data-testid"?: string; onClick?: (event: MouseEvent) => void; children?: ReactNode }>;
function elements(tree: ReactNode): Button[] {
  return Children.toArray(tree).flatMap((child) => isValidElement<Button["props"]>(child) ? [child, ...elements(child.props.children)] : []);
}
function cardProps(node: StudioGraphNode, onOpenSubgraph?: (node: StudioGraphNode) => void): NodeProps<StudioFlowNode> {
  return {
    id: node.id, data: { node, graph, status: undefined, onXray: vi.fn(), ...(onOpenSubgraph === undefined ? {} : { onOpenSubgraph }) },
    type: "studio", selected: false, dragging: false, draggable: false, selectable: true, deletable: false, isConnectable: false,
    zIndex: 0, positionAbsoluteX: 0, positionAbsoluteY: 0
  };
}

describe("subgraph navigation controls", () => {
  it("breadcrumbs render Root and every ancestor with accessible current-page and context-preserving links", () => {
    const crumbs = subgraphView(graph, nested.id).crumbs;
    const markup = renderToStaticMarkup(<GraphBreadcrumbs crumbs={crumbs} route={route} />);
    expect(markup).toContain('aria-label="Graph location"');
    expect(markup).toMatch(/Whole graph[\s\S]*Research[\s\S]*Deep child/);
    expect(markup).toContain('<span aria-current="page">Deep child</span>');
    const links = [...markup.matchAll(/href="([^"]+)"/g)].map((match) => match[1]!.replace(/&amp;/g, "&"));
    expect(links.map(parseRoute)).toEqual(crumbs.slice(0, -1).map((crumb) => ({ ...route, focusId: crumb.id, xray: crumb.xray })));
    // The current location is a serializable hash, so a browser history entry restores run/step and focus together.
    expect(parseRoute(routeHash(route))).toEqual(route);
  });

  it("the whole graph shows no location line: there is nowhere to go back to", () => {
    const root: GraphRoute = { ...route, focusId: undefined, xray: 0 };
    const markup = renderToStaticMarkup(<GraphBreadcrumbs crumbs={subgraphView(graph, undefined).crumbs} route={root} />);
    expect(markup).toBe("");
  });

  it("Root stays a link when it collapses an expanded root graph", () => {
    const expanded: GraphRoute = { ...route, focusId: undefined, xray: 1 };
    const markup = renderToStaticMarkup(<GraphBreadcrumbs crumbs={subgraphView(graph, undefined).crumbs} route={expanded} />);
    const href = /href="([^"]+)"/.exec(markup)![1]!.replace(/&amp;/g, "&");
    expect(parseRoute(href)).toEqual({ ...expanded, xray: 0 });
    expect(markup).toContain(">Whole graph</a>");
  });

  it("Root remains an escape link when the selected child graph is missing", () => {
    const missing: GraphRoute = { ...route, focusId: "deleted-child", xray: 0 };
    const markup = renderToStaticMarkup(<GraphBreadcrumbs crumbs={subgraphView(graph, missing.focusId).crumbs} route={missing} />);
    const href = /href="([^"]+)"/.exec(markup)![1]!.replace(/&amp;/g, "&");
    expect(parseRoute(href)).toEqual({ ...missing, focusId: undefined, xray: 0 });
    expect(markup).toContain(">Whole graph</a>");
    expect(markup).not.toContain('aria-current="page"');
  });

  it.each(["workflow", "map"] as const)("Open on a %s calls focus instead of globally expanding sibling graphs", (kind) => {
    const open = vi.fn();
    const node = { ...nested, kind, subgraph: { ...nested.subgraph!, mode: kind } };
    const props = cardProps(node, open);
    const tree = StudioNodeCard(props);
    const markup = renderToStaticMarkup(<ReactFlowProvider>{tree}</ReactFlowProvider>);
    expect(markup).toContain('aria-label="Open Deep child (1 step inside)"');
    const button = elements(tree).find((element) => element.props["data-testid"] === "node-expand")!;
    const stopPropagation = vi.fn();
    button.props.onClick!({ stopPropagation } as unknown as MouseEvent);
    expect(stopPropagation).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledExactlyOnceWith(node);
    expect(props.data.onXray).not.toHaveBeenCalled();
  });

  it("expanded group headers also offer Open without removing Close", () => {
    const open = vi.fn();
    const props = cardProps(parent, open);
    const tree = StudioGroupCard(props);
    const markup = renderToStaticMarkup(<ReactFlowProvider>{tree}</ReactFlowProvider>);
    expect(markup).toContain('aria-label="Open Research"');
    expect(markup).toContain('aria-label="Close Research"');
    elements(tree).find((element) => element.props["data-testid"] === "node-expand")!.props.onClick!({ stopPropagation() {} } as MouseEvent);
    expect(open).toHaveBeenCalledExactlyOnceWith(parent);
  });

  it("Open on a bridged LangGraph subgraph calls focus instead of globally expanding sibling graphs", () => {
    const open = vi.fn();
    const props = cardProps(bridge, open);
    const tree = StudioNodeCard(props);
    const markup = renderToStaticMarkup(<ReactFlowProvider>{tree}</ReactFlowProvider>);
    expect(markup).toContain('aria-label="Open Research (3 steps inside)"');
    elements(tree).find((element) => element.props["data-testid"] === "node-expand")!.props.onClick!({ stopPropagation() {} } as MouseEvent);
    expect(open).toHaveBeenCalledExactlyOnceWith(bridge);
    expect(props.data.onXray).not.toHaveBeenCalled();
  });

  it("an expanded bridged subgraph's group header offers Open without removing Close", () => {
    const open = vi.fn();
    const expanded = { ...bridge, subgraph: { ...bridge.subgraph!, expanded: true } };
    const tree = StudioGroupCard(cardProps(expanded, open));
    const markup = renderToStaticMarkup(<ReactFlowProvider>{tree}</ReactFlowProvider>);
    expect(markup).toContain('aria-label="Open Research"');
    expect(markup).toContain('aria-label="Close Research"');
    elements(tree).find((element) => element.props["data-testid"] === "node-expand")!.props.onClick!({ stopPropagation() {} } as MouseEvent);
    expect(open).toHaveBeenCalledExactlyOnceWith(expanded);
  });

  it("a screen reader hears a bridged subgraph named a subgraph, not a workflow step", () => {
    const doc = graphDoc([gnode("plan", "workflow", { subgraph: { ...bridge.subgraph!, workflowId: "plan", name: "Plan" } }), bridge, gnode("answer", "node")],
      [gedge("plan", bridge.id), gedge(bridge.id, "answer")]);
    const labels = Object.fromEntries(flowNodes(doc, layoutGraph(doc), { statuses: undefined, taken: new Set(), selectedNodeId: undefined }, vi.fn(), "aggregated")
      .map((node) => [node.id, node.ariaLabel]));
    expect(labels).toEqual({ plan: "Plan, workflow step", research: "Research, subgraph", answer: "Answer, node node" });
  });

  it("cards without a focus callback retain the original xray action", () => {
    const props = cardProps(nested);
    elements(StudioNodeCard(props)).find((element) => element.props["data-testid"] === "node-expand")!.props.onClick!({ stopPropagation() {} } as MouseEvent);
    expect(props.data.onXray).toHaveBeenCalledExactlyOnceWith(2);
  });

  it("flowNodes threads the optional focus callback to each card", () => {
    const open = vi.fn();
    const nodes = flowNodes(graph, layoutGraph(graph), { statuses: undefined, taken: new Set(), selectedNodeId: undefined }, vi.fn(), "aggregated", undefined, open);
    expect(nodes).toHaveLength(2);
    for (const node of nodes) expect(node.data.onOpenSubgraph).toBe(open);
  });
});

import { Children, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { StudioClient, type StudioGraphDocument, type StudioRunBreakpoints } from "@omega/studio-protocol/client";
import { ActionHost, deferred } from "../presets/actions.test-helpers.js";
import { BreakpointsScope, useEntryBreakpoints, type BreakpointsValue } from "./Breakpoints.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
const connection = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection }) }));

const graph: StudioGraphDocument = {
  protocol: "studio-graph/1", entryId: "entry", kind: "workflow", static: true, workflowId: null, name: "Example", fingerprint: "fixture",
  entryNodeIds: ["input"], outputNodeId: "final", xray: { requested: 1, available: 1 }, issues: [],
  nodes: ["input", "route", "route:inner", "final"].map((id) => ({ id, localId: id, depth: id === "route:inner" ? 1 : 0,
    parentId: id === "route:inner" ? "route" : null, kind: "tool", label: id, description: null, config: null, fingerprint: id, subgraph: null })),
  edges: ["input", "route", "route:inner"].map((source) => ({ id: source, localId: source, source, target: source === "input" ? "route" : "final",
    parentId: source === "route:inner" ? "route" : null, kind: null, label: null, condition: null, config: null }))
};
const pause = "Pause after every step", clear = "Clear all pause points";
const everyStep = { before: ["final"], after: ["input", "route", "final"] }, empty = { before: [], after: [] };
const key = "omega-studio-breakpoints:entry";

function button(node: ReactNode, name: string): (() => void) | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<{ children?: ReactNode; onClick?: () => void }>(child)) continue;
    if (child.type === "button" && child.props.children === name) return child.props.onClick;
    const nested = button(child.props.children, name);
    if (nested) return nested;
  }
  return undefined;
}

let host: ActionHost;
afterEach(() => { host?.unmount(); vi.unstubAllGlobals(); });
function mount(liveRunId?: string) {
  const store = new Map([[key, JSON.stringify({ before: ["final"], after: ["input"] })]]);
  const save = vi.fn((k: string, value: string) => store.set(k, value));
  vi.stubGlobal("window", { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: save } });
  vi.stubGlobal("document", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  const api = new StudioClient({ baseUrl: "http://127.0.0.1", token: "fixture" });
  const send = vi.fn().mockRejectedValue(new Error("Not applied"));
  vi.spyOn(api, "send").mockImplementation(((method: string, ...rest: unknown[]) => method === "GET" ? new Promise(() => {}) : send(method, ...rest)) as typeof api.send);
  connection.call.mockImplementation((callback: (client: StudioClient) => Promise<unknown>) => callback(api));
  let doc = graph, value: BreakpointsValue;
  function View() {
    value = useEntryBreakpoints({ entryId: "entry", liveRunId, graph: doc, selectedNodeId: undefined });
    return <BreakpointsScope value={value}>{null}</BreakpointsScope>;
  }
  host = new ActionHost(() => <View />);
  return { save, send, saved: () => JSON.parse(store.get(key)!), nextRun: () => value.sendable(),
    html: () => renderToStaticMarkup(<>{host.tree}</>), show: (next: StudioGraphDocument) => { doc = next; host.render(); },
    click: (name: string) => {
      const action = button(host.tree, name);
      if (!action) throw new Error(`Missing button: ${name}`);
      action(); host.render();
    } };
}

it("keeps the pause points and sends nothing when every step would not fit the server's request limit", () => {
  Object.assign(connection, { info: { limits: { maxBodyBytes: 40 } } });
  try {
    const view = mount("running");
    view.click(pause);
    expect(view.save).not.toHaveBeenCalled();
    expect(view.send).not.toHaveBeenCalled();
    expect(view.saved()).toEqual({ before: ["final"], after: ["input"] });
    expect(view.html()).toContain("too many steps to pause after each one on this server");
    expect(view.html()).not.toContain("Saved for next run ·");
  } finally { Reflect.deleteProperty(connection, "info"); }
});

it("pauses after every step when the set fits the server's request limit", () => {
  Object.assign(connection, { info: { limits: { maxBodyBytes: 4096 } } });
  try {
    const view = mount();
    view.click(pause);
    expect(view.saved()).toEqual(everyStep);
  } finally { Reflect.deleteProperty(connection, "info"); }
});

it.each([[pause, everyStep], [clear, empty]] as const)("%s saves once and replaces the live run’s whole set once", async (action, expected) => {
  const view = mount("running"), pending = deferred<StudioRunBreakpoints>();
  view.send.mockReturnValueOnce(pending.promise);
  view.click(action); await host.settle();
  expect(view.save).toHaveBeenCalledTimes(1);
  expect(view.saved()).toEqual(expected);
  expect(view.nextRun()).toEqual(action === clear ? undefined : expected);
  expect(view.send).toHaveBeenCalledTimes(1);
  expect(view.send).toHaveBeenCalledWith("PUT", "/studio/v1/runs/running/breakpoints", expected);
  expect(view.html()).toContain("Saved for next run · Applying to this run");
  pending.resolve({ runId: "running", breakpoints: expected, live: true }); await host.settle();
  expect(view.html()).toContain("Saved for next run · Applied to this run");
});

it("keeps the next run’s pause points when applying to the live run fails", async () => {
  const view = mount("running"); view.click(pause); await host.settle();
  expect(view.nextRun()).toEqual(everyStep);
  expect(view.saved()).toEqual(everyStep);
  expect(view.html()).toContain("Saved for next run · Could not apply to this run");
});

it("announces that clearing the saved pause points leaves none for the next run", () => {
  const view = mount();
  view.click(clear);
  expect(view.html()).toMatch(/role="status"[^>]*>No pause points for the next run<\/div>/);
  expect(view.nextRun()).toBeUndefined();
  view.click(pause);
  expect(view.html()).toMatch(/role="status"[^>]*>Saved for next run<\/div>/);
});

it("names the whole workflow as the target of both actions", () => {
  const view = mount();
  expect(view.html()).toContain("<legend>Stop at steps in the whole workflow</legend>");
});

it("does not offer pause actions on a bridge map whose edges are for display only", () => {
  const view = mount();
  view.show({ ...graph, kind: "bridge" });
  expect(view.nextRun()).toBeUndefined();
  expect(view.html()).not.toContain(pause); expect(view.html()).not.toContain(clear);
});

it("offers the actions only while a step can take an after-point", () => {
  const view = mount();
  expect(view.html()).toContain(pause); expect(view.html()).toContain(clear);
  view.show({ ...graph, edges: [] });
  expect(view.html()).toContain(pause); expect(view.html()).toContain(clear);
  view.show({ ...graph, nodes: [], edges: [] });
  expect(view.html()).not.toContain(pause); expect(view.html()).not.toContain(clear);
});

it("pauses after the steps the map shows, never the hidden children of a collapsed step", () => {
  const embedded = { workflowId: "child", name: "Child", mode: "workflow", nodeCount: 1, edgeCount: 0, totalNodeCount: 1,
    entryNodeIds: ["route:inner"], outputNodeId: "route:inner" } as const;
  const declared = { ...graph, nodes: graph.nodes.map((node) => node.id === "route" ? { ...node, kind: "workflow" as const, subgraph: { ...embedded, expanded: true } } : node) };
  const collapsed = { ...declared, xray: { requested: 0, available: 1 }, breakpointDeclaration: declared,
    nodes: declared.nodes.filter((node) => node.parentId === null).map((node) => node.id === "route" ? { ...node, subgraph: { ...embedded, expanded: false } } : node) };
  const view = mount();
  view.show(collapsed);
  view.click(pause);
  expect(view.saved()).toEqual(everyStep);
  view.show(declared);
  view.click(pause);
  expect(view.saved()).toEqual({ before: ["final"], after: ["input", "route", "route:inner", "final"] });
});

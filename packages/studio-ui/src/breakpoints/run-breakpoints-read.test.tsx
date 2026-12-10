// The map draws the selected run's OWN pause points (GET /studio/v1/runs/{id}/breakpoints), read once per session while
// the run has not ended; the browser's saved set stays the next run's. A click edits what is shown, then saves and sends it.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioGraphDocument } from "@omega/studio-protocol/client";
import { ActionHost, deferred } from "../presets/actions.test-helpers.js";
import { BreakpointDots, BreakpointsScope, useEntryBreakpoints, type BreakpointsValue } from "./Breakpoints.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));
const graph: StudioGraphDocument = {
  protocol: "studio-graph/1", entryId: "entry", kind: "workflow", static: true, workflowId: null, name: "Example", fingerprint: "fixture",
  entryNodeIds: ["input"], outputNodeId: "final", xray: { requested: 0, available: 0 }, issues: [],
  nodes: ["input", "route", "final"].map((id) => ({ id, localId: id, parentId: null, depth: 0, kind: "tool", label: id,
    description: null, config: null, fingerprint: id, subgraph: null })),
  edges: ["input", "route"].map((source, i) => ({ id: source, localId: source, parentId: null, source, target: i === 0 ? "route" : "final",
    kind: null, label: null, condition: null, config: null }))
};
const KEY = "omega-studio-breakpoints:entry";
const hosts: ActionHost[] = [];
let saved: Map<string, string>;
let calls: Array<{ method: string | undefined; url: string; body: unknown }>;
let read: () => Promise<Response>, put: (body: unknown) => Promise<Response>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
beforeEach(() => {
  saved = new Map([[KEY, JSON.stringify({ before: ["route"], after: [] })]]);
  calls = [];
  read = () => new Promise(() => undefined);
  put = (body) => Promise.resolve(json({ runId: "one", breakpoints: body, live: true }));
  vi.stubGlobal("window", { localStorage: { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) } });
  vi.stubGlobal("document", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  const api = new StudioClient({ baseUrl: "http://127.0.0.1", token: "fixture", fetch: async (url, init) => {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method: init?.method, url: String(url), body });
    return init?.method === "GET" ? read() : put(body);
  } });
  connectionState.connection.call.mockImplementation((callback: (client: StudioClient) => Promise<unknown>) => callback(api));
});
afterEach(() => { for (const host of hosts.splice(0)) host.unmount(); vi.unstubAllGlobals(); vi.clearAllMocks(); });
function mount(runId: string | null = "one") {
  let entryId = "entry", value: BreakpointsValue, liveRunId: string | undefined = runId ?? undefined;
  function View() {
    value = useEntryBreakpoints({ entryId, liveRunId, graph, selectedNodeId: "route" });
    return <BreakpointsScope value={value}><BreakpointDots nodeId="route" name="Route" /></BreakpointsScope>;
  }
  const host = new ActionHost(() => <View />); hosts.push(host);
  const html = () => renderToStaticMarkup(<>{host.tree}</>);
  const ring = (side: "before" | "after") => /aria-pressed="(true|false)"/.exec(new RegExp(`<button[^>]*data-side="${side}"[^>]*>`).exec(html())?.[0] ?? "")?.[1];
  return { host, html, ring, value: () => value,
    toggle: (side: "before" | "after" = "before") => { value.toggle("route", side); host.render(); },
    navigate: (run: string | undefined) => { liveRunId = run; host.render(); } };
}
const gets = () => calls.filter((call) => call.method === "GET");
const runSet = (before: string[], after: string[], runId = "one") => () => Promise.resolve(json({ runId, breakpoints: { before, after }, live: true }));
const OWN = "Showing this run’s own pause points. A change here applies to this run and is saved for the next run.";
const FAILED = "Could not read this run’s pause points. Showing the ones saved for the next run.";

describe("the map draws the selected run's own pause points", () => {
  it("draws the selected run's own pause points, not this browser's saved ones", async () => {
    read = runSet([], ["route"]);
    const view = mount(); await view.host.settle();
    expect(gets()).toHaveLength(1);
    expect(gets()[0]!.url).toMatch(/\/studio\/v1\/runs\/one\/breakpoints$/);
    expect(view.ring("before")).toBe("false"); expect(view.ring("after")).toBe("true");
    expect(view.html()).toContain(OWN);
    expect(view.value().sendable()).toEqual({ before: ["route"], after: [] });
    expect(JSON.parse(saved.get(KEY)!)).toEqual({ before: ["route"], after: [] });
    expect(calls.filter((call) => call.method === "PUT")).toEqual([]);
  });

  it("a click edits the run's own set and never replaces it with the saved one", async () => {
    read = runSet([], ["route"]);
    const view = mount(); await view.host.settle();
    view.toggle("before"); await view.host.settle();
    expect(calls.filter((call) => call.method === "PUT").map((call) => call.body)).toEqual([{ before: ["route"], after: ["route"] }]);
    expect(JSON.parse(saved.get(KEY)!)).toEqual({ before: ["route"], after: ["route"] });
  });

  it.each([
    ["a 404", () => Promise.resolve(json({ error: { code: "not_found", message: "private server detail" } }, 404))],
    ["another run's answer", runSet([], [], "other")],
    ["an answer with no breakpoints", () => Promise.resolve(json({ runId: "one", live: true }))]
  ] as const)("keeps the saved pause points and says so when the run's set cannot be read (%s)", async (_name, answer) => {
    read = answer;
    const view = mount(); await view.host.settle();
    expect(view.ring("before")).toBe("true");
    expect(view.html()).toContain(FAILED);
    expect(view.html()).not.toContain("private server detail");
    expect(calls.filter((call) => call.method === "PUT")).toEqual([]);
  });

  it("reads nothing without a run that has not ended, and drops a read that lands after a click or navigation", async () => {
    const none = mount(null); await none.host.settle();
    expect(gets()).toEqual([]);
    none.host.unmount();

    const late = deferred<Response>(); read = () => late.promise;
    const clicked = mount(); await clicked.host.settle();
    expect(gets()).toHaveLength(1);
    clicked.toggle("after"); await clicked.host.settle();
    late.resolve(json({ runId: "one", breakpoints: { before: [], after: [] }, live: true })); await clicked.host.settle();
    expect(JSON.parse(saved.get(KEY)!)).toEqual({ before: ["route"], after: ["route"] });
    expect(clicked.ring("before")).toBe("true"); expect(clicked.ring("after")).toBe("true");
    expect(clicked.html()).not.toContain("Showing this run’s own");
    clicked.host.unmount();

    const old = deferred<Response>(); let reads = 0;
    read = () => reads++ === 0 ? old.promise : new Promise(() => undefined); // run two's own read never lands
    const moved = mount(); await moved.host.settle();
    expect(gets()).toHaveLength(2); // the first scenario's read and this one's
    moved.navigate("two"); const before = moved.html();
    old.resolve(json({ runId: "one", breakpoints: { before: [], after: ["route"] }, live: true })); await moved.host.settle();
    expect(moved.html()).toBe(before);
  });
});

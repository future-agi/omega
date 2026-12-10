import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, StudioClientError, type StudioGraphDocument, type StudioRunBreakpoints } from "@omega/studio-protocol/client";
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
const accepted = (runId = "one", before: readonly string[] = ["route"], live = true): StudioRunBreakpoints => ({ runId, breakpoints: { before, after: [] }, live });
const hosts: ActionHost[] = [];
let saved: Map<string, string>;
beforeEach(() => {
  saved = new Map();
  vi.stubGlobal("window", { localStorage: { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) } });
  vi.stubGlobal("document", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
});
afterEach(() => { for (const host of hosts.splice(0)) host.unmount(); vi.unstubAllGlobals(); vi.clearAllMocks(); });
function mount(runId: string | undefined = "one") {
  let entryId = "entry", value: BreakpointsValue;
  let liveRunId: string | undefined = runId;
  function View() {
    value = useEntryBreakpoints({ entryId, liveRunId, graph, selectedNodeId: "route" });
    return <BreakpointsScope value={value}><BreakpointDots nodeId="route" name="Route" /></BreakpointsScope>;
  }
  const host = new ActionHost(() => <View />); hosts.push(host);
  return { host, html: () => renderToStaticMarkup(<>{host.tree}</>), value: () => value,
    toggle: (side: "before" | "after" = "before") => { value.toggle("route", side); host.render(); },
    navigate: (run: string | undefined, entry = entryId) => { liveRunId = run; entryId = entry; host.render(); } };
}
function connect() {
  const send = vi.fn(async (): Promise<StudioRunBreakpoints> => accepted());
  const api = new StudioClient({ baseUrl: "http://127.0.0.1", token: "fixture", fetch: async (_url, init) => init?.method === "GET" ? new Promise<Response>(() => {}) : new Response(JSON.stringify(await send()), { status: 200 }) });
  connectionState.connection.call.mockImplementation((callback: (client: StudioClient) => Promise<unknown>) => callback(api));
  return send;
}

describe("breakpoint preference and run acceptance", () => {
  it.each([409, 422])("keeps the saved preference and exposes a %s refusal, then clears it on a relevant success", async (status) => {
    const send = connect(); send.mockRejectedValueOnce(new StudioClientError(status, "invalid_run", "private server detail"));
    const view = mount(); view.toggle(); await view.host.settle();
    expect(view.value().set.before).toEqual(["route"]);
    expect(JSON.parse(saved.get("omega-studio-breakpoints:entry")!)).toEqual({ before: ["route"], after: [] });
    expect(view.html()).toContain('aria-pressed="true"');
    expect(view.html()).toContain('role="status"');
    expect(view.html()).toContain("Could not apply to this run");
    expect(view.html()).toContain("Saved for next run");
    expect(view.html()).not.toMatch(/Pausing|Applied to this run|private server detail/);
    send.mockResolvedValueOnce(accepted("one", [])); view.toggle(); await view.host.settle();
    expect(view.html()).toContain("Applied to this run");
    expect(view.html()).not.toContain("Could not apply");
  });

  it("shows pending visibly until the server accepts, including paused-run acceptance for Continue", async () => {
    const send = connect(), pending = deferred<StudioRunBreakpoints>(); send.mockReturnValueOnce(pending.promise);
    const view = mount(); view.toggle(); await view.host.settle();
    expect(view.html()).toContain("Applying to this run"); expect(view.html()).toContain('role="status"');
    expect(view.html()).not.toContain("Applied to this run");
    pending.resolve(accepted("one", ["route"], false)); await view.host.settle();
    expect(view.html()).toContain("Accepted for this run’s Continue"); expect(view.html()).not.toContain("Applied to this run");
  });

  it.each(["success", "failure"] as const)("ignores a prior run's deferred %s after navigation", async (result) => {
    const send = connect(), old = deferred<StudioRunBreakpoints>(); send.mockReturnValueOnce(old.promise);
    const view = mount(); view.toggle(); await view.host.settle(); view.navigate("two");
    send.mockResolvedValueOnce(accepted("two", [])); view.toggle(); await view.host.settle();
    expect(view.html()).toContain("Applied to this run"); const before = view.html();
    if (result === "success") old.resolve(accepted()); else old.reject(new Error("old refusal"));
    await view.host.settle(); expect(view.html()).toBe(before);
  });

  it.each(["success", "failure"] as const)("ignores deferred %s after entry changes or unmount", async (result) => {
    const send = connect(), old = deferred<StudioRunBreakpoints>(); send.mockReturnValueOnce(old.promise);
    const view = mount(); view.toggle(); await view.host.settle(); view.navigate("one", "other");
    const before = view.html();
    if (result === "success") old.resolve(accepted()); else old.reject(new Error("old refusal"));
    await view.host.settle(); expect(view.html()).toBe(before); expect(view.value().set.before).toEqual([]);
    const last = deferred<StudioRunBreakpoints>(); send.mockReturnValueOnce(last.promise);
    view.toggle(); await view.host.settle(); view.host.unmount(); last.reject(new Error("unmounted")); await view.host.settle();
  });

  it("a future-only choice never claims live application or sends an update", async () => {
    const send = connect(), view = mount(); view.navigate(undefined); view.toggle(); await view.host.settle();
    expect(view.html()).toContain("Saved for next run"); expect(view.html()).not.toMatch(/Pausing|Applied to this run|Applying to this run/);
    expect(send).not.toHaveBeenCalled();
  });

  it("uses the accepted set, not the selected set, and checks the response run", async () => {
    const send = connect(); send.mockResolvedValueOnce(accepted("one", []));
    const view = mount(); view.toggle(); await view.host.settle();
    expect(view.value().set.before).toEqual(["route"]); expect(view.html()).toContain("This run accepted different pause points");
    expect(view.html()).not.toMatch(/Pausing|Applied to this run/);
    send.mockResolvedValueOnce(accepted("other", [])); view.toggle(); await view.host.settle();
    expect(view.html()).toContain("Could not apply to this run");
  });

  it.each(["success", "failure"] as const)("serializes overlapping edits and never lets an older %s acknowledge the current set", async (result) => {
    const send = connect(), first = deferred<StudioRunBreakpoints>(), second = deferred<StudioRunBreakpoints>();
    send.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const view = mount(); view.toggle(); await view.host.settle(); view.toggle("after"); await view.host.settle();
    expect(send).toHaveBeenCalledTimes(1);
    if (result === "success") first.resolve(accepted()); else first.reject(new Error("older refusal"));
    await view.host.settle(); expect(send).toHaveBeenCalledTimes(2);
    expect(view.html()).toContain("Applying to this run"); expect(view.html()).not.toMatch(/Applied to this run|Could not apply/);
    second.resolve({ runId: "one", breakpoints: { before: ["route"], after: ["route"] }, live: true }); await view.host.settle();
    expect(view.html()).toContain("Applied to this run"); expect(view.html()).not.toContain("Applying to this run");
  });

  it("sends an already queued removal after navigating away without changing the new run's feedback", async () => {
    const send = connect(), first = deferred<StudioRunBreakpoints>();
    send.mockReturnValueOnce(first.promise).mockResolvedValueOnce(accepted("one", []));
    const view = mount(); view.toggle(); await view.host.settle(); view.toggle(); await view.host.settle();
    view.navigate("two"); const before = view.html();
    first.resolve(accepted()); await view.host.settle();
    expect(send).toHaveBeenCalledTimes(2);
    expect(view.html()).toBe(before);
    expect(view.value().set.before).toEqual([]);
  });

  it("keeps edits serialized when returning to a run with an outstanding update", async () => {
    const send = connect(), first = deferred<StudioRunBreakpoints>(), second = deferred<StudioRunBreakpoints>();
    send.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const view = mount(); view.toggle(); await view.host.settle();
    view.navigate("two"); view.navigate("one"); view.toggle(); await view.host.settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(view.html()).toContain("Applying to this run");
    first.resolve(accepted()); await view.host.settle();
    expect(send).toHaveBeenCalledTimes(2);
    expect(view.html()).not.toContain("Applied to this run");
    second.resolve(accepted("one", [])); await view.host.settle();
    expect(view.html()).toContain("Applied to this run");
    expect(view.value().set.before).toEqual([]);
  });

  it("accumulates edits made before React renders again", async () => {
    connect(); const view = mount(); const toggle = view.value().toggle;
    toggle("route", "before"); toggle("route", "after"); view.host.render(); await view.host.settle();
    expect(view.value().set).toEqual({ before: ["route"], after: ["route"] });
  });
});

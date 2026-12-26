// RED first: registry-driven assertions run against the unchanged base without importing a missing component.
// Real callbacks and the protocol client's HTTP serialization; only browser leaves/hooks are mocked.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioCheckpoint, type StudioEntry, type StudioRunView, type StudioThreadStateUpdateResult } from "@omega/studio-protocol/client";
import { EditStateDrawer } from "./EditStateDrawer.js";
import { STUDIO_DRAWERS, STUDIO_MENU_ITEMS } from "../app/registry.js";
import { ActionHost, change, click, controls, deferred } from "../presets/actions.test-helpers.js";
import { runFromView, type RunModel } from "../run/run-model.js";
import { TurnMenu } from "../story/TurnMenu.js";
import { RunMenu, runMenuItems } from "./RunMenu.js";

const h = vi.hoisted(() => ({ narrow: false, broken: false, ready: true, generation: 1, realLoad: false,
  lastRunId: "run-1" as string | null, navigate: vi.fn(), close: vi.fn(), fetch: vi.fn<typeof fetch>() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: h.ready ? "ready" : "unreachable" } }), useOptionalConnection: () => undefined }));
vi.mock("../router/useRoute.js", () => ({ useRoute: () => [{ kind: "home" }, h.navigate] }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: h.generation }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ project: { threads: { "thread/one": { lastRunId: h.lastRunId } } } }) }));
vi.mock("../app/hooks.js", async (original) => {
  const actual = await original<typeof import("../app/hooks.js")>();
  return { ...actual, useMediaQuery: () => h.narrow,
    useLoad: (key: string, request: (client: StudioClient) => Promise<StudioEntry>) => h.realLoad ? actual.useLoad(key, request) :
      { state: "ready", value: { ...entry, runnable: !h.broken,
        loadError: h.broken ? { code: "module_failed", message: "Could not load", hint: null } : null } satisfies StudioEntry }
  };
});
vi.mock("../fork/JsonEditor.js", () => ({ JsonEditor: ({ initial, label, onChange, ...aria }: import("../fork/JsonEditor.js").JsonEditorProps & { readonly invalid?: boolean; readonly describedBy?: string }) =>
  <textarea data-testid="state-json" aria-label={label} aria-invalid={aria.invalid} aria-describedby={aria.describedBy} defaultValue={initial} onChange={(event) => onChange(event.target.value)} /> }));

const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: (input, init) => h.fetch(input, init) });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api) };
const entry: StudioEntry = {
  id: "entry", label: "Entry", kind: "workflow", source: { module: "./entry.ts", export: "default" }, status: "ready",
  loadError: null, runnable: true, default: true, fingerprint: "sha256:fixture"
};
const checkpoint = (id: string, superstep: number, count: number): StudioCheckpoint => ({
  id, superstep, phase: "after_superstep", createdAt: "2026-11-16T00:00:00Z", completedNodeIds: ["counter"],
  scheduledNodeIds: ["next"], nextNodeIds: ["next"], matchedEdgeIds: [], state: { input: { untouched: true }, nodes: { counter: { count } } }
});
function view(status: StudioRunView["status"] = "paused"): StudioRunView {
  return {
    id: "run-1", workflowId: "entry", traceId: "trace", entryId: "entry", threadId: "thread/one", status,
    createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:01Z", startedAt: "2026-11-16T00:00:00Z", endedAt: null,
    output: null, supersteps: 2, checkpoints: [checkpoint("cp-old", 0, 1), checkpoint("cp-latest", 1, 2)],
    steps: [0, 1].map((superstep): StudioRunView["steps"][number] => ({ nodeId: "counter", kind: "tool", status: "succeeded", superstep,
      startedAt: "2026-11-16T00:00:00Z", endedAt: "2026-11-16T00:00:01Z", input: null, output: { count: superstep + 1 } }))
  };
}
function result(): StudioThreadStateUpdateResult {
  return {
    run: { ...view(), id: "run-edited" },
    plan: { kind: "fork", runId: "run-1", checkpointId: "cp-latest", step: 2, editedNodeIds: ["counter"], inheritedNodeIds: ["counter"],
      reroute: { removedEdgeIds: [], addedEdgeIds: [] }, frontier: ["next"], wasFrontier: ["next"], willRun: ["next"], nowUnreachable: [],
      inheritedDecisions: [], droppedDecisions: [], drift: { status: "ok", reason: null, nodeIds: [], acknowledged: false }, notRewound: [] },
    state: { runId: "run-edited", threadId: "thread/one", status: "paused", checkpointId: "cp-edited", phase: "after_superstep", superstep: 1,
      values: { nodes: { counter: { count: 9 } } }, next: ["next"], completed: ["counter"], output: null }
  };
}
let host: ActionHost | undefined;
let selected: RunModel;
const item = () => {
  const found = STUDIO_MENU_ITEMS.find((candidate) => candidate.id === "edit-state");
  expect(found, "Edit state must be registered").toBeDefined();
  return found!;
};
function offered(run: RunModel | undefined, lastRunId: string | null = h.lastRunId) {
  // A second optional argument remains callable on r1, so RED fails on behavior, not an import or type error.
  const available: (run: RunModel | undefined, lastRunId?: string | null) => boolean = item().available;
  return available(run, lastRunId);
}
function mount() {
  const drawer = STUDIO_DRAWERS.find((candidate) => candidate.id === "edit-state");
  expect(drawer, "Edit state editor must be registered").toBeDefined();
  const Drawer = EditStateDrawer;
  host = new ActionHost(() => <Drawer close={h.close} entryId="entry" runId={selected.runId} run={selected} threadId="thread/one" focus={undefined} />);
  return host;
}
const html = () => renderToStaticMarkup(host!.tree);
beforeEach(() => {
  vi.clearAllMocks(); h.narrow = false; h.broken = false; h.ready = true; h.generation = 1; h.realLoad = false;
  h.lastRunId = "run-1"; selected = runFromView(view());
  h.fetch.mockResolvedValue(new Response(JSON.stringify(result()), { status: 201 }));
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", { location: new URL("http://studio.test/#/e/entry?run=run-1"), innerHeight: 900 });
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("edit state menu", () => {
  it.each(["succeeded", "failed", "cancelled", "interrupted", "waiting", "paused"] as const)("offers Edit state for a stopped %s run", (status) => {
    expect(offered(runFromView(view(status)))).toBe(true);
  });
  it.each(["running", "queued"] as const)("does not offer Edit state while %s", (status) => {
    expect(offered(runFromView(view(status)))).toBe(false);
  });
  it("does not offer Edit state without a thread, a checkpoint, or a loaded run", () => {
    expect(offered(runFromView({ ...view(), threadId: null }))).toBe(false);
    expect(offered(runFromView({ ...view(), checkpoints: [] }))).toBe(false);
    expect(offered(undefined)).toBe(false);
  });
  it("removes Edit state under the shared read-only and broken-page gate", () => {
    expect(runMenuItems(STUDIO_MENU_ITEMS, true)).not.toContain(item());
    expect(runMenuItems(STUDIO_MENU_ITEMS, false)).toContain(item());
  });
  it("opens the registered editor from the actual run menu callback", () => {
    const openDrawer = vi.fn();
    host = new ActionHost(() => <RunMenu items={[item()]} context={{ run: selected, openDrawer, openRunOptions: vi.fn(), runAgain: vi.fn() }} />);
    click(host, "run-menu"); click(host, "run-menu-edit-state");
    expect(openDrawer).toHaveBeenCalledExactlyOnceWith("edit-state");
  });
  it("offers Edit state only for the thread's known newest run", () => {
    expect(offered(selected, "run-newer")).toBe(false);
    expect(offered(selected, null)).toBe(false);
    expect(item().available(selected)).toBe(false);
    expect(offered(selected, "run-1")).toBe(true);
  });
  it("removes Edit state from an open run menu when the thread advances", () => {
    host = new ActionHost(() => <RunMenu items={[item()]} context={{ run: selected, openDrawer: vi.fn(), openRunOptions: vi.fn(), runAgain: vi.fn() }} />);
    click(host, "run-menu"); expect(controls(host.tree, "run-menu-edit-state")).toHaveLength(1);
    h.lastRunId = "run-newer"; host.render();
    expect(controls(host.tree, "run-menu-edit-state")).toHaveLength(0);
  });
  it("keeps a shown-run-only action off another turn's menu", () => {
    const action = { id: "edit-state", label: "Edit state", group: "turn" as const, select: vi.fn(), available: (id: string) => id === "run-1" };
    host = new ActionHost(() => <TurnMenu runId="run-other" answer="" link="" level="answers" setLevel={vi.fn()} actions={[action]} />);
    click(host, "turn-menu");
    expect(controls(host.tree, "turn-action-edit-state")).toHaveLength(0);
  });
});

function expectEditorRefusal() {
  expect(controls(host!.tree, "edit-state-drawer")).toHaveLength(1);
  const drawer = html();
  expect(drawer).toContain("State can be edited when this run has stopped on a writable page.");
  expect(drawer).not.toMatch(/<(?:input|select|textarea)\b|\bcontenteditable=|data-testid="edit-state-(?:as-json|save)"/i);
}

describe("edit state editor", () => {
  it("mounts the current run's editor through the drawer registry", async () => {
    const registration = STUDIO_DRAWERS.filter(({ id }) => id === "edit-state");
    expect(registration).toHaveLength(1);
    const Drawer = registration[0]!.Drawer;
    host = new ActionHost(() => <Drawer close={h.close} entryId="entry" runId={selected.runId} run={selected} threadId="thread/one" focus={undefined} />);
    await host.settle();
    expect(controls(host.tree, "edit-state-drawer")).toHaveLength(1);
    const fields = controls(host.tree, "state-field-count");
    expect(fields).toHaveLength(1);
    expect(fields[0]!.props.value).toBe("2");
  });

  it("never mounts editable values for a historical run", () => {
    h.lastRunId = "run-newer"; mount();
    expect(controls(host!.tree, "state-json")).toHaveLength(0);
    expect(controls(host!.tree, "edit-state-save")).toHaveLength(0);
  });
  it("shows the refusal without any value controls for a historical run", () => {
    h.lastRunId = "run-newer";
    mount();
    expectEditorRefusal();
  });

  it("unmounts editable values when the thread advances while the drawer is open", () => {
    mount(); click(host!, "edit-state-as-json"); change(host!, "state-json", '{"count":9}');
    h.lastRunId = "run-newer"; host!.render();
    expect(controls(host!.tree, "state-json")).toHaveLength(0);
    expect(controls(host!.tree, "edit-state-save")).toHaveLength(0);
    expect(h.fetch).not.toHaveBeenCalled();
  });
  it("shows what the fork changed also when its run reaches the page before the answer, and as long as the person stays", async () => {
    const pending = deferred<Response>(); h.fetch.mockReturnValue(pending.promise);
    mount(); change(host!, "state-field-count", "9"); click(host!, "edit-state-save");
    // The fork is the conversation's newest run now, and runs: this run could not be edited any more.
    h.lastRunId = "run-edited"; host!.render();
    expect(controls(host!.tree, "edit-state-save")[0]!.props.disabled).toBe(true);
    pending.resolve(new Response(JSON.stringify(result()), { status: 201 })); await host!.settle();
    expect(controls(host!.tree, "edit-state-result")).toHaveLength(1);
    host!.render();
    expect(controls(host!.tree, "edit-state-result")).toHaveLength(1);
    expect(h.navigate).not.toHaveBeenCalled(); expect(h.close).not.toHaveBeenCalled();
    click(host!, "edit-state-open-run");
    expect(h.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "thread", threadId: "thread/one", runId: "run-edited", xray: 0 });
    expect(h.close).toHaveBeenCalledOnce();
  });
  it("takes the values away after a refused fork when the run cannot be edited any more", async () => {
    const pending = deferred<Response>(); h.fetch.mockReturnValue(pending.promise);
    mount(); click(host!, "edit-state-save");
    h.lastRunId = "run-newer"; host!.render();
    pending.resolve(new Response(JSON.stringify({ error: { code: "checkpoint_gone", message: "Gone." } }), { status: 409 })); await host!.settle();
    expect(controls(host!.tree, "edit-state-save")).toHaveLength(0);
    expect(html()).toContain("State can be edited when this run has stopped on a writable page.");
    expect(h.close).not.toHaveBeenCalled();
  });
  it("refreshes entry availability through useLoad after a dev generation change", async () => {
    h.realLoad = true;
    const broken: StudioEntry = { ...entry, runnable: false, loadError: { code: "module_failed", message: "Could not load", hint: null } };
    h.fetch.mockResolvedValueOnce(new Response(JSON.stringify(entry), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(broken), { status: 200 }));
    mount(); await host!.settle();
    expect(controls(host!.tree, "edit-state-save")).toHaveLength(1);
    expect(h.fetch).toHaveBeenCalledTimes(1);
    h.generation++; host!.render(); await host!.settle();
    expect(h.fetch).toHaveBeenCalledTimes(2);
    expect(h.fetch.mock.calls.map(([url]) => url)).toEqual([
      "http://studio.test/studio/v1/entries/entry", "http://studio.test/studio/v1/entries/entry"
    ]);
    expect(controls(host!.tree, "state-json")).toHaveLength(0);
    expect(controls(host!.tree, "edit-state-save")).toHaveLength(0);
    expect(h.navigate).not.toHaveBeenCalled();
  });
  it("removes the open JSON editor and form controls when the reloaded entry cannot run", async () => {
    h.realLoad = true;
    const broken: StudioEntry = { ...entry, runnable: false, loadError: { code: "module_failed", message: "Could not load", hint: null } };
    h.fetch.mockResolvedValueOnce(new Response(JSON.stringify(entry), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(broken), { status: 200 }));
    mount(); await host!.settle();
    expect(controls(host!.tree, "state-field-count")).toHaveLength(1);
    click(host!, "edit-state-as-json");
    expect(controls(host!.tree, "state-json")).toHaveLength(1);

    h.generation++; host!.render(); await host!.settle();
    expectEditorRefusal();
  });

  it("names the selected asNode in the editor heading", () => {
    mount(); expect(html()).toContain("Edit state: counter");
  });
  it("prefills the latest writable checkpoint's node values, not the workflow envelope", () => {
    mount();
    expect(html()).toContain('data-testid="state-field-count"');
    expect(html()).not.toContain('data-testid="state-field-untouched"');
    click(host!, "edit-state-as-json");
    expect(html()).toContain('&quot;count&quot;: 2');
    expect(html()).not.toContain('&quot;untouched&quot;');
    expect(html()).toContain("Continue");
  });
  it("posts edited values with the exact checkpoint, shows the result, and opens the returned paused run without executing it", async () => {
    mount(); click(host!, "edit-state-as-json"); change(host!, "state-json", '{"count":9}'); click(host!, "edit-state-save"); await host!.settle();
    expect(h.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = h.fetch.mock.calls[0]!;
    expect(url).toBe("http://studio.test/studio/v1/threads/thread%2Fone/state");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ values: { count: 9 }, asNode: "counter", checkpointId: "cp-latest" });
    expect(controls(host!.tree, "edit-state-result")).toHaveLength(1);
    expect(h.navigate).not.toHaveBeenCalled(); expect(h.close).not.toHaveBeenCalled();
    click(host!, "edit-state-open-run");
    expect(h.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "thread", threadId: "thread/one", runId: "run-edited", xray: 0 });
    expect(h.close).toHaveBeenCalledOnce();
  });
  it("edits a step's keys as labelled fields and posts the same whole output, JSON only behind Edit as JSON", async () => {
    mount();
    expect(html()).not.toContain('data-testid="state-json"');
    expect(html()).toContain("Edit as JSON");
    change(host!, "state-field-count", "9"); click(host!, "edit-state-save"); await host!.settle();
    expect(JSON.parse(String(h.fetch.mock.calls[0]![1]?.body))).toEqual({ values: { count: 9 }, asNode: "counter", checkpointId: "cp-latest" });
  });
  it("keeps ids and traces out of the form and sends them back unchanged", async () => {
    selected = runFromView({ ...view(), checkpoints: [{ ...checkpoint("cp-latest", 1, 2), state: { nodes: { counter: { id: "run_abc", traceId: "trace_1", count: 2, note: "hi", flag: true, tags: ["a"] } } } }] });
    mount();
    const text = html();
    for (const key of ["count", "note", "flag", "tags"]) expect(text).toContain(`data-testid="state-field-${key}"`);
    for (const key of ["id", "traceId"]) expect(text).not.toContain(`data-testid="state-field-${key}"`);
    expect(text).not.toMatch(/run_abc|trace_1/);
    change(host!, "state-field-note", "bye"); click(host!, "edit-state-save"); await host!.settle();
    expect(JSON.parse(String(h.fetch.mock.calls[0]![1]?.body)).values).toEqual({ id: "run_abc", traceId: "trace_1", count: 2, note: "bye", flag: true, tags: ["a"] });
  });
  it("blocks a number field that is not a number, in words, before sending", async () => {
    mount(); change(host!, "state-field-count", "many"); click(host!, "edit-state-save"); await host!.settle();
    expect(h.fetch).not.toHaveBeenCalled();
    expect(html()).toContain("count needs a number.");
  });
  it("refuses a value of another type than the step held, at its field, in the form and as JSON, before sending", async () => {
    selected = runFromView({ ...view(), checkpoints: [{ ...checkpoint("cp-latest", 1, 2), state: { nodes: { counter: { count: 2, meta: { a: 1 }, empty: null } } } }] });
    mount(); change(host!, "state-field-meta", '"oops"'); click(host!, "edit-state-save"); await host!.settle();
    expect(h.fetch, "a form value of another type must not be sent").not.toHaveBeenCalled();
    const described = (testId: string) => {
      const field = controls(host!.tree, testId)[0] as { readonly props: Readonly<Record<string, unknown>> } | undefined;
      expect(field?.props["aria-invalid"], "the edited field is marked invalid").toBe(true);
      const id = field?.props["aria-describedby"];
      expect(typeof id, "the invalid field names the element that says what is wrong").toBe("string");
      expect(html(), "the named problem element is on the page").toContain(`id="${String(id)}"`);
    };
    described("state-field-meta");
    change(host!, "state-field-meta", '{"a":2}'); click(host!, "edit-state-as-json");
    change(host!, "state-json", '{"count":2,"meta":"x","empty":null}'); click(host!, "edit-state-save"); await host!.settle();
    expect(h.fetch, "a JSON value of another type must not be sent").not.toHaveBeenCalled();
    described("state-json");
    change(host!, "state-json", '{"count":3,"meta":{"b":1},"empty":"anything","added":[1]}'); click(host!, "edit-state-save"); await host!.settle();
    expect(JSON.parse(String(h.fetch.mock.calls[0]?.[1]?.body)).values, "same types, a null key, and a new key are sent").toEqual({ count: 3, meta: { b: 1 }, empty: "anything", added: [1] });
  });
  it("does not drop a field with a problem when switching to JSON: it asks to fix it first", () => {
    mount(); change(host!, "state-field-count", "12a"); click(host!, "edit-state-as-json");
    expect(html()).toContain("count needs a number.");
    expect(html()).toContain("Fix it first");
    expect(controls(host!.tree, "state-json")).toHaveLength(0);
  });
  it("carries a JSON edit back into the form", () => {
    mount(); click(host!, "edit-state-as-json"); change(host!, "state-json", '{"count":7,"extra":"x"}'); click(host!, "edit-state-as-form");
    expect(html()).toContain('data-testid="state-field-extra"');
    expect(html()).toContain('value="7"');
  });
  it("shows Continue and Open run together in the bar once saved, and Continue starts the run's next steps", async () => {
    mount(); change(host!, "state-field-count", "9"); click(host!, "edit-state-save"); await host!.settle();
    const bar = renderToStaticMarkup(<>{controls(host!.tree, "edit-state-actions")}</>);
    expect(bar).toContain('data-testid="edit-state-continue"');
    expect(bar).toContain('data-testid="edit-state-open-run"');
    h.fetch.mockResolvedValue(new Response(JSON.stringify({}), { status: 202 }));
    click(host!, "edit-state-continue"); await host!.settle();
    const [url, init] = h.fetch.mock.calls[1]!;
    expect(String(url)).toContain("/studio/v1/runs/run-edited/continue");
    expect(init?.method).toBe("POST");
    expect(h.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "thread", threadId: "thread/one", runId: "run-edited", xray: 0 });
  });
  it("closes after Continue also when the run goes on before its answer comes", async () => {
    mount(); change(host!, "state-field-count", "9"); click(host!, "edit-state-save"); await host!.settle();
    const pending = deferred<Response>(); h.fetch.mockReturnValue(pending.promise);
    click(host!, "edit-state-continue");
    // The run's own update comes first, and its values are no longer editable: the page of the fork stays until the answer.
    selected = runFromView(view("running")); host!.render();
    expect(controls(host!.tree, "edit-state-continue")[0]!.props.disabled).toBe(true);
    pending.resolve(new Response(JSON.stringify({}), { status: 202 })); await host!.settle();
    expect(h.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "thread", threadId: "thread/one", runId: "run-edited", xray: 0 });
    expect(h.close).toHaveBeenCalledOnce();
  });
  it("leaves another drawer alone when the person closed this one after Continue", async () => {
    mount(); change(host!, "state-field-count", "9"); click(host!, "edit-state-save"); await host!.settle();
    const pending = deferred<Response>(); h.fetch.mockReturnValue(pending.promise);
    click(host!, "edit-state-continue"); host!.unmount();
    pending.resolve(new Response(JSON.stringify({}), { status: 202 })); await host!.settle();
    expect(h.close).not.toHaveBeenCalled();
  });
  it("keeps the actions in a bar that stays in view, with 44 px targets", async () => {
    const { readFileSync } = await import("node:fs");
    const css = readFileSync(new URL("../fork/fork.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.fork-actions-bar\s*\{[^}]*position:\s*sticky;[^}]*bottom:\s*-16px/);
    expect(css).toMatch(/\.fork-actions-bar \.button\s*\{[^}]*min-height:\s*44px/);
  });
  it.each([
    [409, "thread_busy", "Another run is executing on this thread."],
    [422, "checkpoint_not_found", "The checkpoint is no longer on the newest run."]
  ] as const)("shows the server's %i refusal and preserves the edit for retry", async (status, code, message) => {
    h.fetch.mockResolvedValue(new Response(JSON.stringify({ error: { code, message } }), { status }));
    mount(); click(host!, "edit-state-as-json"); change(host!, "state-json", '{"count":9}'); click(host!, "edit-state-save"); await host!.settle();
    expect(html()).toContain('role="alert"'); expect(html()).toContain(message);
    expect(h.navigate).not.toHaveBeenCalled(); expect(h.close).not.toHaveBeenCalled();
    h.fetch.mockResolvedValue(new Response(JSON.stringify(result()), { status: 201 }));
    click(host!, "edit-state-save"); await host!.settle();
    expect(JSON.parse(String(h.fetch.mock.calls[1]![1]?.body)).values).toEqual({ count: 9 });
    expect(controls(host!.tree, "edit-state-result")).toHaveLength(1);
  });
  it.each(["{", "[]", "null", "{}"])("rejects invalid state values %s before sending", async (text) => {
    mount(); click(host!, "edit-state-as-json"); change(host!, "state-json", text); click(host!, "edit-state-save"); await host!.settle();
    expect(h.fetch).not.toHaveBeenCalled(); expect(html()).toContain('role="alert"');
  });
  it("does not send twice while a save is pending", async () => {
    const pending = deferred<Response>(); h.fetch.mockReturnValue(pending.promise);
    mount(); click(host!, "edit-state-save"); click(host!, "edit-state-save");
    expect(h.fetch).toHaveBeenCalledTimes(1);
    pending.resolve(new Response(JSON.stringify(result()), { status: 201 })); await host!.settle();
    expect(controls(host!.tree, "edit-state-result")).toHaveLength(1);
  });
  it("prefills and submits the selected node when multiple nodes finished together", async () => {
    const latest = { ...checkpoint("cp-parallel", 1, 2), completedNodeIds: ["counter", "other"],
      state: { nodes: { counter: { count: 2 }, other: { count: 4 } } } };
    selected = runFromView({ ...view(), checkpoints: [latest], steps: [...view().steps,
      { ...view().steps[1]!, nodeId: "other", output: { count: 4 } }] });
    mount(); click(host!, "edit-state-as-json"); change(host!, "state-json", '{"count":88}'); change(host!, "edit-state-node", "other");
    click(host!, "edit-state-as-json");
    expect(html()).toContain('&quot;count&quot;: 4'); expect(html()).not.toContain('&quot;count&quot;: 88');
    expect(html()).toContain("Edit state: other");
    click(host!, "edit-state-save"); await host!.settle();
    expect(JSON.parse(String(h.fetch.mock.calls[0]![1]?.body))).toEqual({ checkpointId: "cp-parallel", asNode: "other", values: { count: 4 } });
  });
  it("names each step to edit by the graph's declared label, as the fork panel's Step to edit does, else its id in words", () => {
    const latest = { ...checkpoint("cp-parallel", 1, 2), completedNodeIds: ["counter", "other_step"],
      state: { nodes: { counter: { count: 2 }, other_step: { count: 4 } } } };
    selected = runFromView({ ...view(), checkpoints: [latest], steps: [...view().steps,
      { ...view().steps[1]!, nodeId: "other_step", output: { count: 4 } }] });
    const graph = { nodes: [{ id: "counter", label: "Count the visits" }, { id: "other_step", label: "" }] } as unknown as import("@omega/studio-protocol/client").StudioGraphDocument;
    const props = { close: h.close, entryId: "entry", runId: selected.runId, run: selected, threadId: "thread/one", focus: undefined, graph };
    host = new ActionHost(() => <EditStateDrawer {...props} />);
    const options = (controls(host.tree, "edit-state-node")[0]?.props.children as readonly { readonly props: { readonly value: string; readonly children: string } }[])
      .map((option) => [option.props.value, option.props.children]);
    expect(options).toEqual([["counter", "Count the visits"], ["other_step", "Other step"]]);
  });
  it("locks node selection while saving so another state write cannot start", () => {
    h.fetch.mockReturnValue(deferred<Response>().promise);
    mount(); click(host!, "edit-state-save");
    expect(controls(host!.tree, "edit-state-node")[0]?.props.disabled).toBe(true);
  });
  it("does not navigate when a save resolves after the editor was closed", async () => {
    const pending = deferred<Response>(); h.fetch.mockReturnValue(pending.promise);
    mount(); click(host!, "edit-state-save"); host!.unmount();
    pending.resolve(new Response(JSON.stringify(result()), { status: 201 })); await host!.settle();
    expect(h.navigate).not.toHaveBeenCalled();
  });
  it.each(["broken", "offline", "running"] as const)("does not save when the opened editor becomes %s", (condition) => {
    mount();
    if (condition === "broken") h.broken = true;
    if (condition === "offline") h.ready = false;
    if (condition === "running") selected = runFromView(view("running"));
    host!.render();
    expect(controls(host!.tree, "edit-state-save")).toHaveLength(0);
    expect(h.fetch).not.toHaveBeenCalled();
  });
  it("names the button Fork from here and explains the fork in plain words", () => {
    mount();
    const text = html();
    expect(text).toContain("Fork from here");
    expect(text).toContain("Step to edit");
    expect(text).toContain("Fork from here makes a new branch that stops before the next step. Once it is made, Continue runs the next steps and Open run shows the branch as it is.");
    // The labelled form is the first view, so the help speaks of fields, not typed keys.
    expect(text).toContain("Each field you change replaces the same key in this step");
    expect(text).not.toContain("Each key you type");
    expect(text).not.toMatch(/As node|merged|>Save</);
    expect(controls(host!.tree, "edit-state-save")[0]?.props.children).toEqual("Fork from here");
  });
  it("says Forking while the fork is made", () => {
    h.fetch.mockReturnValue(deferred<Response>().promise);
    mount(); click(host!, "edit-state-save");
    expect(controls(host!.tree, "edit-state-save")[0]?.props.children).toEqual("Forking…");
  });
  it("keeps the fork button when the opened editor becomes narrow", () => {
    mount(); h.narrow = true; host!.render();
    expect(controls(host!.tree, "edit-state-save")).toHaveLength(1);
  });
  it("uses the newest resumable checkpoint rather than the finished copy", () => {
    selected = runFromView({ ...view("succeeded"), checkpoints: [...view().checkpoints,
      { ...checkpoint("cp-finished", 2, 99), phase: "finished", nextNodeIds: [] }] });
    mount(); click(host!, "edit-state-as-json");
    expect(html()).toContain('&quot;count&quot;: 2'); expect(html()).not.toContain('&quot;count&quot;: 99');
  });
});

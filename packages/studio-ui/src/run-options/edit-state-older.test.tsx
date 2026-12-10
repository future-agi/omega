// Edit state on an EARLIER run of an idle thread (LangGraph Studio's time travel + edit state). Registry-driven, so the
// assertions run against the unchanged base without importing a missing component. Real callbacks and the protocol
// client's HTTP serialization; only browser leaves/hooks are mocked.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioCheckpoint, type StudioEntry, type StudioRunView, type StudioThreadStateUpdateResult } from "@omega/studio-protocol/client";
import { EditStateDrawer } from "./EditStateDrawer.js";
import { STUDIO_DRAWERS, STUDIO_MENU_ITEMS } from "../app/registry.js";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { runFromView, type RunModel } from "../run/run-model.js";
import { RunMenu } from "./RunMenu.js";
import * as menuItems from "./menu-items.js";

const h = vi.hoisted(() => ({ narrow: false, broken: false, ready: true, generation: 1, realLoad: false,
  lastRunId: "run-newer" as string | null, lastRunStatus: "succeeded" as string | null, navigate: vi.fn(), close: vi.fn(), fetch: vi.fn<typeof fetch>() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: h.ready ? "ready" : "unreachable" } }), useOptionalConnection: () => undefined }));
vi.mock("../router/useRoute.js", () => ({ useRoute: () => [{ kind: "home" }, h.navigate] }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: h.generation }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ project: { threads: { "thread/one": { lastRunId: h.lastRunId, lastRunStatus: h.lastRunStatus } } } }) }));
vi.mock("../app/hooks.js", async (original) => {
  const actual = await original<typeof import("../app/hooks.js")>();
  return { ...actual, useMediaQuery: () => h.narrow,
    useLoad: (key: string, request: (client: StudioClient) => Promise<StudioEntry>) => h.realLoad ? actual.useLoad(key, request) :
      { state: "ready", value: { ...entry, runnable: !h.broken,
        loadError: h.broken ? { code: "module_failed", message: "Could not load", hint: null } : null } satisfies StudioEntry }
  };
});
vi.mock("../fork/JsonEditor.js", () => ({ JsonEditor: ({ initial, label, onChange }: import("../fork/JsonEditor.js").JsonEditorProps) =>
  <textarea data-testid="state-json" aria-label={label} defaultValue={initial} onChange={(event) => onChange(event.target.value)} /> }));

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
function offered(run: RunModel | undefined, lastRunId: string | null, threadIdle?: boolean) {
  // Extra optional arguments stay callable on the base, so RED fails on behavior, not an import or type error.
  const available = item().available as (run: RunModel | undefined, lastRunId?: string | null, threadIdle?: boolean) => boolean;
  return available(run, lastRunId, threadIdle);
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
  h.lastRunId = "run-newer"; h.lastRunStatus = "succeeded"; selected = runFromView(view());
  h.fetch.mockResolvedValue(new Response(JSON.stringify(result()), { status: 201 }));
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", { location: new URL("http://studio.test/#/e/entry?run=run-1"), innerHeight: 900 });
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

type TurnActionFactory = (input: {
  readonly model: RunModel | undefined; readonly lastRunId: string | null | undefined; readonly threadIdle: boolean;
  readonly openShown: () => void; readonly openOn: (runId: string, drawer: "edit-state") => void;
}) => { readonly id: string; readonly label: string; readonly available?: (runId: string) => boolean; readonly select: (runId: string) => unknown } | undefined;

describe("edit state on an earlier run of an idle thread", () => {
  it("offers Edit state on an older stopped run once the thread is idle, and not while it is busy", () => {
    expect(offered(selected, "run-newer", true)).toBe(true);
    expect(offered(selected, "run-newer", false)).toBe(false);
    expect(offered(selected, "run-newer")).toBe(false);
    expect(offered(runFromView(view("running")), "run-newer", true)).toBe(false);
    expect(offered(runFromView({ ...view(), checkpoints: [] }), "run-newer", true)).toBe(false);
    expect(offered(selected, null, true)).toBe(false);
  });

  it("shows Edit state in an older run's menu when the thread's newest run has stopped, and removes it when the thread runs", () => {
    host = new ActionHost(() => <RunMenu items={[item()]} context={{ run: selected, openDrawer: vi.fn(), openRunOptions: vi.fn(), runAgain: vi.fn() }} />);
    click(host, "run-menu"); expect(controls(host.tree, "run-menu-edit-state")).toHaveLength(1);
    h.lastRunStatus = "running"; host.render();
    expect(controls(host.tree, "run-menu-edit-state")).toHaveLength(0);
  });

  it("mounts the older run's editor through the drawer registry", async () => {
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

  it("edits an older run's newest writable checkpoint and posts that checkpoint", async () => {
    mount(); click(host!, "edit-state-as-json"); change(host!, "state-json", '{"count":9}'); click(host!, "edit-state-save"); await host!.settle();
    expect(h.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = h.fetch.mock.calls[0]!;
    expect(url).toBe("http://studio.test/studio/v1/threads/thread%2Fone/state");
    expect(JSON.parse(String(init?.body))).toEqual({ values: { count: 9 }, asNode: "counter", checkpointId: "cp-latest" });
    expect(h.navigate).not.toHaveBeenCalled();
    click(host!, "edit-state-open-run");
    expect(h.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "thread", threadId: "thread/one", runId: "run-edited", xray: 0 });
  });

  it("does not mount the editor for an older run while the thread is busy", () => {
    h.lastRunStatus = "running"; mount();
    expect(controls(host!.tree, "state-json")).toHaveLength(0);
    expect(controls(host!.tree, "edit-state-save")).toHaveLength(0);
  });

  it("shows the refusal without any value controls for an older run on a busy thread", () => {
    h.lastRunStatus = "running";
    mount();
    expect(controls(host!.tree, "edit-state-drawer")).toHaveLength(1);
    const drawer = html();
    expect(drawer).toContain("State can be edited when this run has stopped on a writable page.");
    expect(drawer).not.toMatch(/<(?:input|select|textarea)\b|\bcontenteditable=|data-testid="edit-state-(?:as-json|save)"/i);
  });

  it("gives every turn of an idle thread an Edit state action that moves to that turn and opens the editor", () => {
    const factory = (menuItems as Record<string, unknown>).editStateTurnAction as TurnActionFactory | undefined;
    expect(typeof factory, "editStateTurnAction must be exported").toBe("function");
    const openShown = vi.fn(), openOn = vi.fn();
    const action = factory!({ model: selected, lastRunId: "run-newer", threadIdle: true, openShown, openOn });
    expect(action).toMatchObject({ id: "edit-state", label: "Edit state" });
    expect(action!.available?.("run-older")).toBe(true);
    expect(action!.available?.("run-1")).toBe(true);
    action!.select("run-older");
    expect(openOn).toHaveBeenCalledExactlyOnceWith("run-older", "edit-state");
    action!.select("run-1");
    expect(openShown).toHaveBeenCalledOnce();
    expect(factory!({ model: selected, lastRunId: "run-newer", threadIdle: false, openShown, openOn })).toBeUndefined();
    expect(factory!({ model: runFromView(view("running")), lastRunId: "run-1", threadIdle: false, openShown, openOn })).toBeUndefined();
  });
});

// Edit state from Thread state history: any saved checkpoint of the thread that update_state would accept (one after a
// step with a next step) offers Edit state while the thread is idle; it opens the JSON editor on that checkpoint, Save
// posts that exact checkpoint to the thread state route and opens the new run. Nothing is shown disabled.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  StudioClient, type StudioCheckpointState, type StudioEntry, type StudioHistoryPage, type StudioRunView, type StudioThreadStateUpdateResult
} from "@omega/studio-protocol/client";
import { ThreadHistoryDrawer } from "./ThreadHistoryDrawer.js";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { runFromView } from "../run/run-model.js";

const h = vi.hoisted(() => ({ narrow: false, ready: true, bridge: false, lastRunStatus: "succeeded" as string | null, navigate: vi.fn(), close: vi.fn(),
  fetch: vi.fn<typeof fetch>() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 1, gate: { kind: h.ready ? "ready" : "unreachable" } }), useLive: () => true }));
vi.mock("../router/useRoute.js", () => ({ useRoute: () => [{ kind: "home" }, h.navigate] }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 1 }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ project: { threads: { "thread-one": { lastRunId: "run-new", lastRunStatus: h.lastRunStatus } } } }) }));
vi.mock("../app/hooks.js", async (original) => ({ ...await original<typeof import("../app/hooks.js")>(), useMediaQuery: () => h.narrow }));
vi.mock("../fork/JsonEditor.js", () => ({ JsonEditor: ({ initial, label, onChange }: import("../fork/JsonEditor.js").JsonEditorProps) =>
  <textarea data-testid="state-json" aria-label={label} defaultValue={initial} onChange={(event) => onChange(event.target.value)} /> }));

const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: (input, init) => h.fetch(input, init) });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api) };
const entry: StudioEntry = {
  id: "entry", label: "Entry", kind: "workflow", source: { module: "./entry.ts", export: "default" }, status: "ready",
  loadError: null, runnable: true, default: true, fingerprint: "sha256:fixture"
};

function saved(id: string, runId: string, superstep: number, next: readonly string[], phase: "after_superstep" | "finished" = "after_superstep"): StudioCheckpointState {
  return { runId, threadId: "thread-one", checkpoint: {
    id, createdAt: `2026-01-0${superstep + 1}T00:00:00Z`, superstep, phase, state: { input: { untouched: true }, nodes: { counter: { count: superstep + 1 } } },
    completedNodeIds: ["counter"], scheduledNodeIds: [...next], nextNodeIds: [...next], matchedEdgeIds: []
  } };
}
const ended = saved("checkpoint-ended", "run-new", 2, []);
const finished = saved("checkpoint-finished", "run-new", 2, [], "finished");
const earlier = saved("checkpoint-earlier", "run-earlier", 0, ["next"]);
const history: StudioHistoryPage = { order: "newest_first", items: [finished, ended, earlier], before: null };

function runView(id: string, status: StudioRunView["status"] = "succeeded"): StudioRunView {
  return {
    id, workflowId: "entry", traceId: "trace", entryId: "entry", threadId: "thread-one", status,
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:01Z", startedAt: "2026-01-01T00:00:00Z", endedAt: null, output: null, supersteps: 1,
    checkpoints: [earlier.checkpoint],
    steps: [{ nodeId: "counter", kind: "tool", status: "succeeded", superstep: 0, startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:00:01Z", input: null, output: { count: 1 } }]
  };
}
function result(): StudioThreadStateUpdateResult {
  return {
    run: { ...runView("run-edited", "paused") },
    plan: { kind: "fork", runId: "run-earlier", checkpointId: "checkpoint-earlier", step: 1, editedNodeIds: ["counter"], inheritedNodeIds: [],
      reroute: { removedEdgeIds: [], addedEdgeIds: [] }, frontier: ["next"], wasFrontier: ["next"], willRun: ["next"], nowUnreachable: [],
      inheritedDecisions: [], droppedDecisions: [], drift: { status: "ok", reason: null, nodeIds: [], acknowledged: false }, notRewound: [] },
    state: { runId: "run-edited", threadId: "thread-one", status: "paused", checkpointId: "cp-edited", phase: "after_superstep", superstep: 0,
      values: { nodes: { counter: { count: 9 } } }, next: ["next"], completed: ["counter"], output: null }
  };
}
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

let host: ActionHost | undefined;
function mount() {
  const Drawer = ThreadHistoryDrawer;
  const shown = runFromView({ ...runView("run-new"), checkpoints: [ended.checkpoint, finished.checkpoint] });
  host = new ActionHost(() => <Drawer close={h.close} entryId="entry" runId="run-new" run={shown} threadId="thread-one" focus={undefined} />);
  return host;
}
const posts = () => h.fetch.mock.calls.filter(([, init]) => init?.method === "POST");

beforeEach(() => {
  vi.clearAllMocks(); h.narrow = false; h.ready = true; h.bridge = false; h.lastRunStatus = "succeeded";
  h.fetch.mockImplementation(async (input, init) => {
    const url = String(input);
    if (init?.method === "POST") return json(result(), 201);
    if (url.includes("/history")) return json(history);
    if (url.endsWith("/studio/v1/entries/entry")) return json(h.bridge ? { ...entry, kind: "bridge" } : { ...entry, stateChannels: [{ name: "notes", reducer: "append" }] });
    if (url.endsWith("/studio/v1/runs/run-earlier")) return json(runView("run-earlier"));
    return json({ error: { code: "not_found", message: url } }, 404);
  });
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", { location: new URL("http://studio.test/#/e/entry?run=run-new"), innerHeight: 900 });
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("Thread state history: Edit state on an earlier checkpoint", () => {
  it("offers Edit state only on a checkpoint update_state accepts (after a step, with a next step)", async () => {
    mount(); await host!.settle();
    const offered = controls(host!.tree, "thread-history-edit-state");
    expect(offered).toHaveLength(1);
    expect(renderToStaticMarkup(<>{offered}</>)).not.toContain("disabled");
  });

  it("says a list channel is added to, in the history editor too: its own field names the reducer, as the entry's drawer does", async () => {
    mount(); await host!.settle();
    click(host!, "thread-history-edit-state"); await host!.settle();
    const text = renderToStaticMarkup(<>{host!.tree}</>);
    expect(controls(host!.tree, "edit-state-channel-add-notes")).toHaveLength(1);
    expect(text).toContain("Adds to the list");
    expect(text).toContain("Reducer: append");
  });

  it("opens the JSON editor on that checkpoint's node values and posts exactly that checkpoint, then opens the new run", async () => {
    mount(); await host!.settle();
    click(host!, "thread-history-edit-state"); await host!.settle();
    click(host!, "edit-state-as-json");
    expect(renderToStaticMarkup(<>{host!.tree}</>)).toContain("&quot;count&quot;: 1");
    change(host!, "state-json", '{"count":9}'); click(host!, "edit-state-save"); await host!.settle();
    expect(posts()).toHaveLength(1);
    const [url, init] = posts()[0]!;
    expect(url).toBe("http://studio.test/studio/v1/threads/thread-one/state");
    expect(JSON.parse(String(init?.body))).toEqual({ checkpointId: "checkpoint-earlier", asNode: "counter", values: { count: 9 } });
    click(host!, "edit-state-open-run");
    expect(h.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "thread", threadId: "thread-one", runId: "run-edited", xray: 0 });
    expect(h.close).toHaveBeenCalledOnce();
  });

  it("keeps an open Edit state and its fork's result when the thread turns busy before the fork's answer comes back", async () => {
    // The fork is a new run of the thread: its stream can say the thread is busy before the POST answers.
    let respond: ((response: Response) => void) | undefined;
    const answer = h.fetch.getMockImplementation()!;
    h.fetch.mockImplementation(async (input, init) => init?.method === "POST" ? new Promise<Response>((resolve) => { respond = resolve; }) : answer(input, init));
    mount(); await host!.settle();
    click(host!, "thread-history-edit-state"); await host!.settle();
    click(host!, "edit-state-as-json");
    change(host!, "state-json", '{"count":9}'); click(host!, "edit-state-save"); await host!.settle();
    h.lastRunStatus = "running"; host!.render(); await host!.settle();
    expect(controls(host!.tree, "edit-state-save"), "the editor stays while the fork is made").toHaveLength(1);
    respond!(json(result(), 201)); await host!.settle();
    expect(controls(host!.tree, "edit-state-continue"), "the fork's Continue is shown").toHaveLength(1);
    expect(controls(host!.tree, "edit-state-open-run"), "the fork's Open run is shown").toHaveLength(1);
    expect(h.close, "the history stays open").not.toHaveBeenCalled();
    expect(h.navigate, "the page is not sent to the fork in the history's place").not.toHaveBeenCalled();
  });

  it.each([["busy", () => { h.lastRunStatus = "running"; }], ["offline", () => { h.ready = false; }]] as const)(
    "offers no Edit state while the page is %s", async (_name, set) => {
      set(); mount(); await host!.settle();
      expect(controls(host!.tree, "thread-history-checkpoint").length).toBeGreaterThan(0);
      expect(controls(host!.tree, "thread-history-edit-state")).toHaveLength(0);
    });

  it("offers Edit state on a narrow page", async () => {
    h.narrow = true; mount(); await host!.settle();
    expect(controls(host!.tree, "thread-history-edit-state").length).toBeGreaterThan(0);
  });

  it("on a bridge entry, offers Edit state only on a checkpoint mapped to the agent's own root checkpoint on this thread", async () => {
    h.bridge = true;
    const mapped = saved("checkpoint-mapped", "run-earlier", 0, ["next"]);
    const withMapping = { ...mapped, checkpoint: { ...mapped.checkpoint, state: { ...mapped.checkpoint.state,
      bridge: { entryId: "entry", sdkCheckpoint: { threadId: "thread-one", checkpointNs: "", checkpointId: "native-1" } } } } };
    const page: StudioHistoryPage = { order: "newest_first", items: [withMapping, earlier], before: null };
    const answer = h.fetch.getMockImplementation()!;
    h.fetch.mockImplementation(async (input, init) => String(input).includes("/history") ? json(page) : answer(input, init));
    mount(); await host!.settle();
    expect(controls(host!.tree, "thread-history-checkpoint")).toHaveLength(2);
    expect(controls(host!.tree, "thread-history-edit-state")).toHaveLength(1);
  });
});

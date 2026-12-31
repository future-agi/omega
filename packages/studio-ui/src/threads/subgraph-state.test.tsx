// Subgraph state from Thread state history (scripted fetch; the subgraph payloads are protocol fixtures, not a live run).
// Opening Subgraph state on a saved checkpoint reads that checkpoint with subgraphs=true; on a bridge entry (idle thread)
// a child with a next step takes Edit subgraph state on its own namespace.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  StudioClient, type StudioCheckpointState, type StudioEntry, type StudioHistoryPage, type StudioRunView, type StudioThreadSubgraphState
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

function runView(id: string): StudioRunView {
  return {
    id, workflowId: "entry", traceId: "trace", entryId: "entry", threadId: "thread-one", status: "succeeded",
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:01Z", startedAt: "2026-01-01T00:00:00Z", endedAt: null, output: null, supersteps: 1,
    checkpoints: [earlier.checkpoint], steps: []
  };
}
const child = (over: Partial<StudioThreadSubgraphState> = {}): StudioThreadSubgraphState => ({
  node: "sub", namespace: "sub:task-1", cut: false, subgraphs: [{
    node: "mid", namespace: "sub:task-1|mid:task-2", cut: false, subgraphs: [],
    state: { runId: "run-new", threadId: "thread-one", status: "waiting", checkpointId: "c2", phase: "after_superstep", superstep: null, values: { deep: "value" }, next: ["x"], completed: [], output: null }
  }],
  state: { runId: "run-new", threadId: "thread-one", status: "waiting", checkpointId: "c1", phase: "after_superstep", superstep: null, values: { steps: ["input", "sa"] }, next: ["sb"], completed: [], output: null },
  ...over
});
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const threadState = (extra: Record<string, unknown>) => ({ threadId: "thread-one", runId: "run-new", state: null, ...extra });
const stateReads = () => h.fetch.mock.calls.filter(([url]) => String(url).includes("/state?"));
let reply: () => Response;

let host: ActionHost | undefined;
function mount() {
  const Drawer = ThreadHistoryDrawer;
  const shown = runFromView({ ...runView("run-new"), checkpoints: [ended.checkpoint] });
  host = new ActionHost(() => <Drawer close={h.close} entryId="entry" runId="run-new" run={shown} threadId="thread-one" focus={undefined} />);
  return host;
}
const posts = () => h.fetch.mock.calls.filter(([, init]) => init?.method === "POST");

beforeEach(() => {
  vi.clearAllMocks(); h.narrow = false; h.ready = true; h.bridge = true; h.lastRunStatus = "succeeded";
  reply = () => json(threadState({ subgraphs: [child()] }));
  h.fetch.mockImplementation(async (input, init) => {
    const url = String(input);
    if (init?.method === "POST") return json({ run: { ...runView("run-edited") }, plan: {}, state: {} }, 201);
    if (url.includes("/state?")) return reply();
    if (url.includes("/history")) return json(history);
    if (url.endsWith("/studio/v1/entries/entry")) return json(h.bridge ? { ...entry, kind: "bridge" } : entry);
    return json({ error: { code: "not_found", message: url } }, 404);
  });
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", { location: new URL("http://studio.test/#/e/entry?run=run-new"), innerHeight: 900 });
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("Thread state history: subgraph state of a saved checkpoint", () => {
  it("reads nothing until Subgraph state is opened, then asks for the first (newest) checkpoint with subgraphs=true", async () => {
    mount(); await host!.settle();
    expect(stateReads()).toHaveLength(0);
    expect(controls(host!.tree, "thread-history-subgraphs")[0]!.props.children).toBe("Inside nested steps");
    click(host!, "thread-history-subgraphs"); await host!.settle();
    expect(stateReads().map(([url]) => String(url))).toEqual(["http://studio.test/studio/v1/threads/thread-one/state?checkpointId=checkpoint-finished&subgraphs=true"]);
    const html = renderToStaticMarkup(<>{host!.tree}</>);
    expect(html).toContain("sub:task-1");
    expect(html).toContain("sub:task-1|mid:task-2");
    expect(html).toContain("next: sb");
    expect(html).toContain("<dt>deep</dt><dd><span class=\"history-value-text\" data-testid=\"history-value\">value</span></dd>");
  });

  it.each([
    ["no children", () => json(threadState({ subgraphs: [] })), "subgraph-none"],
    ["unavailable", () => json(threadState({ subgraphs: [], subgraphsUnavailable: { runKind: "bridge", reason: "subgraphs unavailable for this run kind" } })), "subgraph-unavailable"]
  ] as const)("says so when the checkpoint has %s", async (_name, make, testId) => {
    reply = make;
    mount(); await host!.settle();
    click(host!, "thread-history-subgraphs"); await host!.settle();
    expect(controls(host!.tree, testId)).toHaveLength(1);
  });

  it("shows a read failure as an alert", async () => {
    reply = () => json({ error: { code: "thread_busy", message: "busy" } }, 409);
    mount(); await host!.settle();
    click(host!, "thread-history-subgraphs"); await host!.settle();
    expect(renderToStaticMarkup(<>{host!.tree}</>)).toContain("Could not read the nested graph state of this saved point.");
  });

  it("on a bridge entry posts the edit to the child's own namespace and opens the new run", async () => {
    mount(); await host!.settle();
    click(host!, "thread-history-subgraphs"); await host!.settle();
    expect(controls(host!.tree, "subgraph-edit-state")).toHaveLength(1); // only the top child; nested rows offer no edit
    click(host!, "subgraph-edit-state"); await host!.settle();
    change(host!, "state-json", '{"note":"edited"}'); click(host!, "subgraph-save"); await host!.settle();
    expect(posts()).toHaveLength(1);
    const [url, init] = posts()[0]!;
    expect(url).toBe("http://studio.test/studio/v1/threads/thread-one/state");
    expect(JSON.parse(String(init?.body))).toEqual({ checkpointId: "checkpoint-finished", checkpointNs: "sub:task-1", values: { note: "edited" } });
    expect(h.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "thread", threadId: "thread-one", runId: "run-edited", xray: 0 });
    expect(h.close).toHaveBeenCalledOnce();
  });

  it("keeps the editor, what was typed and the reason when the graph refuses the change, which makes the thread busy meanwhile", async () => {
    const usual = h.fetch.getMockImplementation()!;
    let answer!: () => void;
    const refused = new Promise<Response>((resolve) => { answer = () => resolve(json({ error: { code: "invalid_request", message: "Invalid LangGraph state update, node or checkpoint" } }, 422)); });
    h.fetch.mockImplementation((input, init) => init?.method === "POST" ? refused : usual(input, init));
    mount(); await host!.settle();
    click(host!, "thread-history-subgraphs"); await host!.settle();
    click(host!, "subgraph-edit-state"); await host!.settle();
    change(host!, "state-json", '{"rebate":150}'); click(host!, "subgraph-save");
    h.lastRunStatus = "running"; host!.render(); await host!.settle();
    expect(controls(host!.tree, "subgraph-save")).toHaveLength(1);
    answer(); await host!.settle();
    h.lastRunStatus = "failed"; host!.render(); await host!.settle();
    expect(renderToStaticMarkup(<>{host!.tree}</>)).toContain("Nothing was saved: the graph refused this change. sub&#x27;s state shows no rebate. It has steps.");
    expect(controls(host!.tree, "subgraph-save")[0]!.props.disabled).toBe(false);
    expect(h.navigate).not.toHaveBeenCalled();
    h.fetch.mockImplementation(usual);
    click(host!, "subgraph-save"); await host!.settle();
    expect(JSON.parse(String(posts().at(-1)![1]?.body)).values).toEqual({ rebate: 150 });
  });

  it("offers no subgraph edit when the entry is not a bridge, the thread is busy, or the child has no next step", async () => {
    for (const [set, make] of [
      [() => { h.bridge = false; }, undefined], [() => { h.lastRunStatus = "running"; }, undefined],
      [() => undefined, () => json(threadState({ subgraphs: [child({ state: { ...child().state, next: [] } })] }))]
    ] as const) {
      h.bridge = true; h.lastRunStatus = "succeeded"; set();
      if (make !== undefined) reply = make;
      mount(); await host!.settle();
      click(host!, "thread-history-subgraphs"); await host!.settle();
      expect(controls(host!.tree, "subgraph-row").length).toBeGreaterThan(0);
      expect(controls(host!.tree, "subgraph-edit-state")).toHaveLength(0);
      host!.unmount(); host = undefined;
    }
  });
});

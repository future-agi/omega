// Edit state applies the graph's reducers: a declared channel is entered as the value its reducer receives, with the
// reducer named, and the server's resulting state is shown. Real callbacks and the protocol client's HTTP serialization.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioCheckpoint, type StudioEntry, type StudioRunView, type StudioThreadStateUpdateResult } from "@omega/studio-protocol/client";
import { EditStateDrawer } from "./EditStateDrawer.js";
import { STUDIO_DRAWERS } from "../app/registry.js";
import { ActionHost, change, click, controls, deferred } from "../presets/actions.test-helpers.js";
import { runFromView, type RunModel } from "../run/run-model.js";

const h = vi.hoisted(() => ({ narrow: false, broken: false, ready: true, generation: 1, realLoad: false, channels: true, more: [] as { name: string; reducer: string }[],
  lastRunId: "run-1" as string | null, navigate: vi.fn(), close: vi.fn(), fetch: vi.fn<typeof fetch>() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: h.ready ? "ready" : "unreachable" } }) }));
vi.mock("../router/useRoute.js", () => ({ useRoute: () => [{ kind: "home" }, h.navigate] }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: h.generation }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ project: { threads: { "thread/one": { lastRunId: h.lastRunId } } } }) }));
vi.mock("../app/hooks.js", async (original) => {
  const actual = await original<typeof import("../app/hooks.js")>();
  return { ...actual, useMediaQuery: () => h.narrow,
    useLoad: (key: string, request: (client: StudioClient) => Promise<StudioEntry>) => h.realLoad ? actual.useLoad(key, request) :
      { state: "ready", value: { ...entry, ...(h.channels ? { stateChannels: [...entry.stateChannels!, ...h.more] } : { stateChannels: undefined }), runnable: !h.broken,
        loadError: h.broken ? { code: "module_failed", message: "Could not load", hint: null } : null } as StudioEntry }
  };
});
vi.mock("../fork/JsonEditor.js", () => ({ JsonEditor: ({ initial, label, onChange }: import("../fork/JsonEditor.js").JsonEditorProps) =>
  <textarea data-testid="state-json" aria-label={label} defaultValue={initial} onChange={(event) => onChange(event.target.value)} /> }));

const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: (input, init) => h.fetch(input, init) });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api) };
const entry: StudioEntry = {
  id: "entry", label: "Entry", kind: "workflow", source: { module: "./entry.ts", export: "default" }, status: "ready",
  loadError: null, runnable: true, default: true, fingerprint: "sha256:fixture",
  stateChannels: [{ name: "log", reducer: "append", description: "Everything said so far" }, { name: "score", reducer: "sum" }]
} as StudioEntry;
const checkpoint = (id: string, superstep: number, count: number): StudioCheckpoint => ({
  id, superstep, phase: "after_superstep", createdAt: "2026-11-16T00:00:00Z", completedNodeIds: ["counter"],
  scheduledNodeIds: ["next"], nextNodeIds: ["next"], matchedEdgeIds: [], state: { input: { untouched: true }, nodes: { counter: { count } }, state: { log: ["a"], score: 3 } }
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
      values: { nodes: { counter: { count: 2 } }, state: { log: ["a", "b"], score: 3 } }, next: ["next"], completed: ["counter"], output: null }
  };
}
let host: ActionHost | undefined;
let selected: RunModel;
function mount() {
  const drawer = STUDIO_DRAWERS.find((candidate) => candidate.id === "edit-state");
  expect(drawer, "Edit state editor must be registered").toBeDefined();
  const Drawer = EditStateDrawer;
  host = new ActionHost(() => <Drawer close={h.close} entryId="entry" runId={selected.runId} run={selected} threadId="thread/one" focus={undefined} />);
  return host;
}
const html = () => renderToStaticMarkup(host!.tree);
// The opening tag of a control, and its text for a textarea, as the server-rendered page has them.
const tagOf = (id: string) => html().match(new RegExp(`<textarea[^>]*data-testid="${id}"[^>]*>[^<]*`))?.[0] ?? "";
const sent = (at = 0) => JSON.parse(String(h.fetch.mock.calls[at]![1]?.body));
beforeEach(() => {
  vi.clearAllMocks(); h.narrow = false; h.broken = false; h.ready = true; h.generation = 1; h.realLoad = false; h.channels = true; h.more = [];
  h.lastRunId = "run-1"; selected = runFromView(view());
  h.fetch.mockResolvedValue(new Response(JSON.stringify(result()), { status: 201 }));
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", { location: new URL("http://studio.test/#/e/entry?run=run-1"), innerHeight: 900 });
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("edit state with reducers", () => {
  it("names each declared channel's reducer and its current value", () => {
    mount();
    expect(html()).toContain("Reducer: append"); expect(html()).toContain("Reducer: sum");
    expect(controls(host!.tree, "edit-state-channel-add-log")).toHaveLength(1);
    expect(controls(host!.tree, "edit-state-channel-add-score")).toHaveLength(1);
    expect(html()).toContain("&quot;a&quot;");
  });
  it("shows a channel's description when the manifest gives one, with the raw key as a smaller label; a channel without one shows its key", () => {
    mount();
    const log = html().match(/data-testid="edit-state-channel-log".*?data-testid="edit-state-channel-effect-log"/s)?.[0] ?? "";
    expect(log).toContain("<strong>Everything said so far</strong>");
    expect(log).toMatch(/<span class="muted"[^>]*>log<\/span>/);
    const score = html().match(/data-testid="edit-state-channel-score".*?data-testid="edit-state-channel-effect-score"/s)?.[0] ?? "";
    expect(score).toContain("<strong>score</strong>");
    expect(score).not.toContain("Everything said so far");
  });
  it("says a reducer channel is applied by its reducer when you fork, without computing the result", () => {
    mount(); change(host!, "edit-state-channel-add-log", '["b"]');
    expect(html()).toContain("applied by append when you fork");
    expect(html()).not.toContain('[&quot;a&quot;,&quot;b&quot;]');
  });
  it("sends a reducer channel's edit as the value the reducer receives, with the chosen asNode", async () => {
    selected = runFromView({ ...view(), checkpoints: [{ ...checkpoint("cp-parallel", 1, 2), completedNodeIds: ["counter", "other"] }],
      steps: [...view().steps, { ...view().steps[1]!, nodeId: "other", output: { count: 4 } }] });
    mount(); change(host!, "edit-state-node", "other"); change(host!, "edit-state-channel-add-log", '["b"]');
    click(host!, "edit-state-save"); await host!.settle();
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(sent()).toEqual({ checkpointId: "cp-parallel", asNode: "other", values: { log: ["b"] } });
  });
  it("sends a non-reducer key as a replace in the node output, and leaves blank channels out", async () => {
    mount(); click(host!, "edit-state-as-json"); change(host!, "state-json", '{"count":9}'); click(host!, "edit-state-save"); await host!.settle();
    expect(sent()).toEqual({ checkpointId: "cp-latest", asNode: "counter", values: { count: 9 } });
  });
  it("says in JSON mode that a typed key that is a declared channel goes through its reducer, not a replace", () => {
    mount(); click(host!, "edit-state-as-json"); change(host!, "state-json", '{"count":9,"log":["b"]}');
    expect(html()).toContain("log: Adds to the list");
    expect(html()).not.toContain("count: Adds");
  });
  it("does not resend a channel's current value from the node's own values", async () => {
    selected = runFromView({ ...view(), checkpoints: [{ ...checkpoint("cp-latest", 1, 2), state: { nodes: { counter: { count: 2, log: ["a"] } }, state: { log: ["a"], score: 3 } } }] });
    mount(); click(host!, "edit-state-save"); await host!.settle();
    expect(Object.keys(sent().values)).not.toContain("log");
  });
  it.each(["{", "nope"])("blocks a channel edit that is not JSON (%s) before sending", async (text) => {
    mount(); change(host!, "edit-state-channel-add-log", text); click(host!, "edit-state-save"); await host!.settle();
    expect(h.fetch).not.toHaveBeenCalled(); expect(html()).toContain('role="alert"'); expect(html()).toContain("log");
  });
  it.each([["log", '"Customer called"', "log needs a list"], ["score", '["4"]', "score needs a number"], ["facts", '["a"]', "facts needs an object"],
    ["talk", '["hello"]', "talk needs a list of messages"], ["title", "5", "title needs text"]])(
    "names the channel %s and the kind it takes before a value of another kind is sent", async (name, text, words) => {
      h.more = [{ name: "facts", reducer: "merge" }, { name: "talk", reducer: "messages" }, { name: "title", reducer: "last" }];
      selected = runFromView({ ...view(), checkpoints: [{ ...checkpoint("cp-latest", 1, 2), state: { nodes: { counter: { count: 2 } }, state: { log: ["a"], score: 3, facts: {}, talk: [], title: "Old" } } }] });
      mount(); change(host!, `edit-state-channel-add-${name}`, text);
      expect(html()).toContain(words);
      expect(controls(host!.tree, "edit-state-save")[0]!.props.disabled).toBe(true);
      expect(controls(host!.tree, `edit-state-channel-preview-${name}`)).toHaveLength(0);
      click(host!, "edit-state-as-json"); change(host!, `edit-state-channel-add-${name}`, ""); change(host!, "state-json", `{"count":2,"${name}":${text}}`);
      expect(html()).toContain(words);
      expect(controls(host!.tree, "edit-state-save")[0]!.props.disabled).toBe(true);
      expect(h.fetch).not.toHaveBeenCalled();
    });
  it("names the field when the app's own reducer refuses its value", async () => {
    h.more = [{ name: "berth", reducer: "custom" }];
    h.fetch.mockResolvedValue(new Response(JSON.stringify({ error: { code: "invalid_run", message: "Workflow reducer type mismatch." } }), { status: 422 }));
    mount(); change(host!, "edit-state-channel-add-berth", "7"); click(host!, "edit-state-save"); await host!.settle();
    expect(html()).toContain("Could not fork from here: berth has a value of a kind that its reducer does not take.");
    expect(tagOf("edit-state-channel-add-berth")).toContain(">7");
  });
  it("refuses the mark of a hidden value in a channel, which would be stored in that value's place", async () => {
    h.more = [{ name: "access", reducer: "last" }, { name: "facts", reducer: "merge" }];
    selected = runFromView({ ...view(), checkpoints: [{ ...checkpoint("cp-latest", 1, 2), state: { nodes: { counter: { count: 2 } }, state: { access: { region: "north", key: "[redacted]" }, facts: {} } } }] });
    mount(); change(host!, "edit-state-channel-add-access", '{"region":"south","key":"[redacted]"}');
    expect(html()).toContain("access holds [redacted], which stands for a hidden value and is not the value itself.");
    expect(controls(host!.tree, "edit-state-save")[0]!.props.disabled).toBe(true);
    change(host!, "edit-state-channel-add-access", ""); change(host!, "edit-state-channel-add-facts", '{"key":"[redacted]"}');
    expect(html()).toContain("Type the real value, or leave it out.");
    change(host!, "edit-state-channel-add-facts", ""); change(host!, "edit-state-channel-add-access", '{"region":"south","key":"gate-7"}');
    click(host!, "edit-state-save"); await host!.settle();
    expect(sent().values.access).toEqual({ region: "south", key: "gate-7" });
  });
  it("says why the mark of a hidden value typed into a step's output is not sent", () => {
    mount(); click(host!, "edit-state-as-json"); change(host!, "state-json", '{"count":2,"note":"[redacted]"}');
    expect(html()).toContain("note holds [redacted], which stands for a hidden value.");
    expect(controls(host!.tree, "edit-state-save")[0]!.props.disabled).toBe(true);
  });
  it("shows the server's resulting state after a reducer save instead of the typed input", async () => {
    mount(); change(host!, "edit-state-channel-add-log", '["b"]'); click(host!, "edit-state-save"); await host!.settle();
    const [shown] = controls(host!.tree, "edit-state-result");
    expect(shown, "the saved state is shown").toBeDefined();
    expect(renderToStaticMarkup(<>{controls(host!.tree, "edit-state-after")}</>)).toContain(">a, b<");
    expect(html()).toContain("Forked from here.");
    expect(html()).not.toContain("Saved.");
    expect(h.navigate).not.toHaveBeenCalled();
    click(host!, "edit-state-open-run");
    expect(h.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "thread", threadId: "thread/one", runId: "run-edited", xray: 0 });
    expect(h.close).toHaveBeenCalledOnce();
  });
  it("shows the server's refusal in words, applies nothing, and keeps the edit", async () => {
    const message = 'command.update names "score" more than once, and a channel without a reducer takes one value per step.';
    h.fetch.mockResolvedValue(new Response(JSON.stringify({ error: { code: "invalid_run", message } }), { status: 400 }));
    mount(); change(host!, "edit-state-channel-add-log", '["b"]'); click(host!, "edit-state-save"); await host!.settle();
    expect(html()).toContain('role="alert"'); expect(html()).toContain("command.update");
    expect(controls(host!.tree, "edit-state-result")).toHaveLength(0);
    expect(h.navigate).not.toHaveBeenCalled(); expect(h.close).not.toHaveBeenCalled();
    expect(tagOf("edit-state-channel-add-log")).toContain("[&quot;b&quot;]");
    h.fetch.mockResolvedValue(new Response(JSON.stringify(result()), { status: 201 }));
    click(host!, "edit-state-save"); await host!.settle();
    expect(sent(1).values.log).toEqual(["b"]);
  });
  it("gives each channel input an accessible name and leaves it a native, focusable control", () => {
    mount();
    const tag = tagOf("edit-state-channel-add-log");
    expect(tag).toMatch(/^<textarea/); expect(tag).toMatch(/aria-label="[^"]*log[^"]*"/); expect(tag).not.toContain("tabindex");
  });
  it("lists no channel inputs for an entry that declares none", () => {
    h.channels = false; mount();
    expect(controls(host!.tree, "edit-state-channel-add-log")).toHaveLength(0);
    expect(html()).not.toContain("Reducer:");
    expect(controls(host!.tree, "edit-state-save")).toHaveLength(1);
  });
});

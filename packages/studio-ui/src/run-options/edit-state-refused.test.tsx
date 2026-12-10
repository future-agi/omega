// Edit state's Fork from here posts the thread's state (POST /studio/v1/threads/{id}/state), which the server decides as runs:create
// (updateThreadState). A caller whose list refuses runs:create or running the agent (a viewer; a runner without runs:create) reads
// the step's values but cannot change them: the fields are off, the JSON view is read-only, and Fork from here is off in the one
// refused look (disabled, data-refused, the reason as its title) with "Your role can't edit this run's state" on its own line under
// it, in one .refused-control column; pressing it sends nothing. A 403 that still comes back (the list allowed it, the server decided
// otherwise at the attempt) says the same line, not "Could not fork from here: <raw error>". Real callbacks and the protocol client's HTTP serialization; browser leaves mocked as in
// edit-state.test.tsx. Deterministic component interactions; not browser evidence.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioCaller, type StudioCheckpoint, type StudioEntry, type StudioInfo, type StudioRunView } from "@omega/studio-protocol/client";
import { EditStateDrawer, FORK_REFUSED_WORDS } from "./EditStateDrawer.js";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { runFromView, type RunModel } from "../run/run-model.js";

const h = vi.hoisted(() => ({ caller: undefined as StudioCaller | undefined, navigate: vi.fn(), close: vi.fn(), fetch: vi.fn<typeof fetch>() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
  useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } })
}));
vi.mock("../router/useRoute.js", () => ({ useRoute: () => [{ kind: "home" }, h.navigate] }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 1 }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ project: { threads: { "thread/one": { lastRunId: "run-1" } } } }) }));
vi.mock("../app/hooks.js", async (original) => {
  const actual = await original<typeof import("../app/hooks.js")>();
  return { ...actual, useMediaQuery: () => false, useLoad: () => ({ state: "ready", value: entry }) };
});
vi.mock("../fork/JsonEditor.js", () => ({ JsonEditor: ({ initial, label, onChange }: import("../fork/JsonEditor.js").JsonEditorProps) =>
  <textarea data-testid="state-json" aria-label={label} defaultValue={initial} onChange={(event) => onChange(event.target.value)} /> }));

const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: (input, init) => h.fetch(input, init) });
const info = (caller: StudioCaller): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs", "threads", "fork"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }, caller
});
const connection = {
  call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api),
  get info(): StudioInfo | undefined { return h.caller === undefined ? undefined : info(h.caller); }
};
const entry: StudioEntry = {
  id: "entry", label: "Entry", kind: "workflow", source: { module: "./entry.ts", export: "default" }, status: "ready",
  loadError: null, runnable: true, default: true, fingerprint: "sha256:fixture"
};
const checkpoint = (id: string, superstep: number, count: number): StudioCheckpoint => ({
  id, superstep, phase: "after_superstep", createdAt: "2026-11-16T00:00:00Z", completedNodeIds: ["counter"],
  scheduledNodeIds: ["next"], nextNodeIds: ["next"], matchedEdgeIds: [], state: { input: { untouched: true }, nodes: { counter: { count } } }
});
const view = (): StudioRunView => ({
  id: "run-1", workflowId: "entry", traceId: "trace", entryId: "entry", threadId: "thread/one", status: "paused",
  createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:01Z", startedAt: "2026-11-16T00:00:00Z", endedAt: null,
  output: null, supersteps: 2, checkpoints: [checkpoint("cp-latest", 1, 2)],
  steps: [0, 1].map((superstep): StudioRunView["steps"][number] => ({ nodeId: "counter", kind: "tool", status: "succeeded", superstep,
    startedAt: "2026-11-16T00:00:00Z", endedAt: "2026-11-16T00:00:01Z", input: null, output: { count: superstep + 1 } }))
});
const viewer: StudioCaller = { name: "Vera Viewer", kind: "user", may: [] };
const ada: StudioCaller = { name: "Ada Lovelace", kind: "user", may: ["run", "threads:create", "runs:create"] };
// May run the agent in a conversation, but the server decides a fork's state write as runs:create, which this list leaves out.
const chatter: StudioCaller = { name: "Cy Chatter", kind: "user", may: ["run", "threads:create"] };

let host: ActionHost | undefined;
let selected: RunModel;
const mount = () => {
  host = new ActionHost(() => <EditStateDrawer close={h.close} entryId="entry" runId={selected.runId} run={selected} threadId="thread/one" focus={undefined} />);
  return host;
};
const html = () => renderToStaticMarkup(host!.tree);
beforeEach(() => {
  vi.clearAllMocks(); h.caller = undefined; selected = runFromView(view());
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", { location: new URL("http://studio.test/#/e/entry?run=run-1"), innerHeight: 900 });
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("Edit state for a caller whose role may not run the agent", () => {
  it("Fork from here is off in the refused look, its reason the line under it in one .refused-control column", () => {
    h.caller = viewer; mount();
    const save = controls(host!.tree, "edit-state-save")[0]!;
    const props = save.props as Record<string, unknown>;
    expect(props["disabled"]).toBe(true);
    expect(props["data-refused"]).toBe("true");
    expect(props["title"]).toBe(FORK_REFUSED_WORDS);
    const bar = renderToStaticMarkup(<>{controls(host!.tree, "edit-state-actions")}</>);
    expect(bar).toMatch(/<span class="refused-control"><button[^>]*data-testid="edit-state-save"[^>]*>Fork from here<\/button><span id="edit-state-refused" class="quiet refused-note refused-line" data-testid="refused-note">Your role can&#x27;t edit this run&#x27;s state<\/span><\/span>/);
  });

  it("pressing it anyway sends nothing", async () => {
    h.caller = viewer; mount();
    click(host!, "edit-state-save"); await host!.settle();
    expect(h.fetch).not.toHaveBeenCalled();
    expect(controls(host!.tree, "edit-state-result")).toHaveLength(0);
  });

  it("the step's values are read, not edited: the form's fields are off and the JSON view takes no typing", () => {
    h.caller = viewer; mount();
    expect(html()).toMatch(/<input[^>]*data-testid="state-field-count"[^>]*disabled=""|<input[^>]*disabled=""[^>]*data-testid="state-field-count"/);
    click(host!, "edit-state-as-json");
    expect(controls(host!.tree, "state-json")).toHaveLength(0);
    expect(controls(host!.tree, "edit-state-read-only")).toHaveLength(1);
  });

  it("a caller who may run forks as before", async () => {
    h.caller = ada; mount();
    const save = controls(host!.tree, "edit-state-save")[0]!;
    expect((save.props as Record<string, unknown>)["data-refused"]).toBeUndefined();
    expect(html()).not.toContain("Your role can&#x27;t");
  });

  it("a caller who may run but whose list leaves out runs:create (the server's decision for the fork) gets Fork from here off, sending nothing", async () => {
    h.caller = chatter; mount();
    const save = controls(host!.tree, "edit-state-save")[0]!;
    const props = save.props as Record<string, unknown>;
    expect(props["disabled"]).toBe(true);
    expect(props["data-refused"]).toBe("true");
    expect(props["title"]).toBe(FORK_REFUSED_WORDS);
    expect(html()).toContain("Your role can&#x27;t edit this run&#x27;s state");
    click(host!, "edit-state-save"); await host!.settle();
    expect(h.fetch).not.toHaveBeenCalled();
  });
});

describe("a 403 that still comes back from Fork from here", () => {
  it("says the same line as the refusal up front, the server's reason after it, never as a raw error", async () => {
    h.caller = ada;
    h.fetch.mockResolvedValue(new Response(JSON.stringify({ error: { code: "forbidden", message: "Editing state is off for you" } }), { status: 403, headers: { "content-type": "application/json" } }));
    mount(); click(host!, "edit-state-save"); await host!.settle();
    expect(h.fetch).toHaveBeenCalledTimes(1);
    const text = html();
    expect(text).toContain("Your role can&#x27;t edit this run&#x27;s state. Editing state is off for you");
    expect(FORK_REFUSED_WORDS).toBe("Your role can't edit this run's state");
    expect(text).not.toContain("Could not fork from here");
  });
});

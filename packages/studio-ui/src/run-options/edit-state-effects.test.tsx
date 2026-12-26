// Edit state says, per field, whether an edit adds to it or replaces it; every save shows the changed fields with their
// old and new values and the server's state; decision nodes are not offered and the drawer says why. Shaped like the
// `state-edit` fixture entry: title (last) and notes (append). Real callbacks and the protocol client's HTTP serialization.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioCheckpoint, type StudioEntry, type StudioRunView, type StudioThreadStateUpdateResult } from "@omega/studio-protocol/client";
import { EditStateDrawer } from "./EditStateDrawer.js";
import { forgetStateEdits, stateEditOf } from "../fork/state-edit-record.js";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { runFromView, type RunModel } from "../run/run-model.js";

const h = vi.hoisted(() => ({ navigate: vi.fn(), close: vi.fn(), fetch: vi.fn<typeof fetch>() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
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
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api) };
const entry = {
  id: "state-edit", label: "State edit", kind: "workflow", source: { module: "./state-edit.ts", export: "workflow" }, status: "ready",
  loadError: null, runnable: true, default: false, fingerprint: "sha256:fixture",
  stateChannels: [{ name: "title", reducer: "last" }, { name: "notes", reducer: "append" }]
} as StudioEntry;
const shared = { title: "Original title", notes: ["Seed note."] };
const checkpoint = (state: object = { input: { topic: "x" }, nodes: { draft: { content: "First note." } }, state: shared }): StudioCheckpoint => ({
  id: "cp-draft", superstep: 1, phase: "after_superstep", createdAt: "2026-11-16T00:00:00Z", completedNodeIds: ["draft"],
  scheduledNodeIds: ["final"], nextNodeIds: ["final"], matchedEdgeIds: [], state: state as StudioCheckpoint["state"]
});
const step = (nodeId: string, kind: string, superstep = 1): StudioRunView["steps"][number] => ({ nodeId, kind, status: "succeeded", superstep,
  startedAt: "2026-11-16T00:00:00Z", endedAt: "2026-11-16T00:00:01Z", input: null, output: {} } as StudioRunView["steps"][number]);
function view(steps = [step("input", "input", 0), step("draft", "agent")], state?: object): StudioRunView {
  return {
    id: "run-1", workflowId: "state-edit", traceId: "trace", entryId: "state-edit", threadId: "thread/one", status: "succeeded",
    createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:01Z", startedAt: "2026-11-16T00:00:00Z", endedAt: null,
    output: null, supersteps: 3, checkpoints: [checkpoint(state)], steps
  };
}
function result(values: object): StudioThreadStateUpdateResult {
  return {
    run: { ...view(), id: "run-edited", status: "paused" },
    plan: { kind: "fork", runId: "run-1", checkpointId: "cp-draft", step: 2, editedNodeIds: ["draft"], inheritedNodeIds: ["draft"],
      reroute: { removedEdgeIds: [], addedEdgeIds: [] }, frontier: ["final"], wasFrontier: ["final"], willRun: ["final"], nowUnreachable: [],
      inheritedDecisions: [], droppedDecisions: [], drift: { status: "ok", reason: null, nodeIds: [], acknowledged: false }, notRewound: [] },
    state: { runId: "run-edited", threadId: "thread/one", status: "paused", checkpointId: "cp-edited", phase: "after_superstep", superstep: 1,
      values: values as never, next: ["final"], completed: ["draft"], output: null }
  };
}
let host: ActionHost | undefined;
let selected: RunModel;
function mount() {
  const Drawer = EditStateDrawer;
  host = new ActionHost(() => <Drawer close={h.close} entryId="state-edit" runId={selected.runId} run={selected} threadId="thread/one" focus={undefined} />);
  return host;
}
const html = () => renderToStaticMarkup(host!.tree);
const decode = (markup: string) => markup.replace(/<[^>]+>/g, "").replaceAll("&quot;", '"').replaceAll("&#x27;", "'").replaceAll("&amp;", "&");
const text = (id: string) => decode(renderToStaticMarkup(<>{controls(host!.tree, id)}</>));
const prop = (id: string, name: string): unknown => (controls(host!.tree, id)[0]?.props as Record<string, unknown> | undefined)?.[name];
const rows = (prefix: string) => controls(host!.tree, `${prefix}-field-row`).map((row) => renderToStaticMarkup(row).replace(/<[^>]+>/g, " ").replace(/\s+/g, " "));
beforeEach(() => {
  vi.clearAllMocks(); forgetStateEdits(); selected = runFromView(view());
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", { location: new URL("http://studio.test/#/e/state-edit?run=run-1"), innerHeight: 900 });
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("add or replace, in words, before saving", () => {
  it("says a last channel replaces its value and an append channel adds to the list", () => {
    mount();
    expect(prop("edit-state-channel-title", "data-effect")).toBe("replaces");
    expect(prop("edit-state-channel-notes", "data-effect")).toBe("adds");
    expect(text("edit-state-channel-effect-title")).toBe("Replaces the current value. Type the text as it reads, without quotes.");
    expect(text("edit-state-channel-effect-notes")).toBe("Adds to the list: enter a list, and each value in it is appended.");
    expect(html()).not.toContain("it does not replace the channel");
  });
  it("names the replace in the last channel's field and its preview", () => {
    mount();
    expect(prop("edit-state-channel-add-title", "aria-label")).toBe("title: text that replaces the current value");
    change(host!, "edit-state-channel-add-title", '"Edited title"');
    expect(text("edit-state-channel-preview-title")).toBe('Replaces the current value with "Edited title" when you fork.');
    change(host!, "edit-state-channel-add-title", "Words as they read");
    expect(text("edit-state-channel-preview-title")).toBe('Replaces the current value with "Words as they read" when you fork.');
    change(host!, "edit-state-channel-add-notes", '["added by hand"]');
    expect(text("edit-state-channel-preview-notes")).toBe('Adds ["added by hand"], applied by append when you fork.');
  });
  it("says the step's output keys replace", () => {
    mount();
    expect(prop("edit-state-node-effect", "data-effect")).toBe("replaces");
    expect(text("edit-state-node-effect")).toMatch(/^Replaces the current value\. Each field you change replaces the same key in this step's output at step 2/);
  });
});

describe("every save shows the edit and the resulting state", () => {
  it("after a node-output-only save: the result panel, the changed field with old and new values, and Open run", async () => {
    h.fetch.mockResolvedValue(new Response(JSON.stringify(result({ input: { topic: "x" }, nodes: { draft: { content: "Edited note." } }, state: shared })), { status: 201 }));
    mount(); click(host!, "edit-state-as-json"); change(host!, "state-json", '{"content":"Edited note."}'); click(host!, "edit-state-save"); await host!.settle();
    expect(controls(host!.tree, "edit-state-result")).toHaveLength(1);
    expect(rows("edit-state-edited")).toEqual([" nodes.draft.content · Changed Before the edit First note. After the edit Edited note. "]);
    expect(html()).toContain("State after the fork");
    expect(h.navigate).not.toHaveBeenCalled();
    click(host!, "edit-state-open-run");
    expect(h.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "thread", threadId: "thread/one", runId: "run-edited", xray: 0 });
  });
  it("after a channel save: the replaced title and the added note, each with its old and new value", async () => {
    const after = { input: { topic: "x" }, nodes: { draft: { content: "First note." } }, state: { title: "Edited title", notes: ["Seed note.", "added by hand"] } };
    h.fetch.mockResolvedValue(new Response(JSON.stringify(result(after)), { status: 201 }));
    mount(); change(host!, "edit-state-channel-add-title", '"Edited title"'); change(host!, "edit-state-channel-add-notes", '["added by hand"]');
    click(host!, "edit-state-save"); await host!.settle();
    expect(JSON.parse(String(h.fetch.mock.calls[0]![1]?.body)).values).toMatchObject({ title: "Edited title", notes: ["added by hand"] });
    expect(rows("edit-state-edited")).toEqual([
      " state.title · Changed Before the edit Original title After the edit Edited title ",
      " state.notes[1] · Added Before the edit Not present After the edit added by hand "
    ]);
    expect(controls(host!.tree, "edit-state-edited-field-after").every((value) => (value.props as Record<string, unknown>)["data-changed"] === true)).toBe(true);
  });
  it("keeps the edit for the fork's lineage note", async () => {
    const after = { nodes: { draft: { content: "First note." } }, state: { ...shared, title: "Edited title" } };
    h.fetch.mockResolvedValue(new Response(JSON.stringify(result(after)), { status: 201 }));
    mount(); change(host!, "edit-state-channel-add-title", '"Edited title"'); click(host!, "edit-state-save"); await host!.settle();
    expect(stateEditOf("run-edited")).toEqual({
      before: { nodes: { draft: { content: "First note." } }, state: shared },
      after: { nodes: { draft: { content: "First note." } }, state: { ...shared, title: "Edited title" } }
    });
  });
});

describe("decision nodes are not offered", () => {
  it("leaves an approval out of the step choices and says why in one sentence", () => {
    selected = runFromView(view([step("input", "input", 0), step("draft", "agent"), step("review", "approval")],
      { nodes: { draft: { content: "First note." }, review: { approved: true } }, state: shared }));
    mount();
    const options = controls(host!.tree, "edit-state-node")[0]!.props.children as Array<{ props: { value: string } }>;
    expect(options.map((option) => option.props.value)).toEqual(["draft"]);
    expect(controls(host!.tree, "edit-state-refused").map((line) => (line.props as Record<string, unknown>)["data-node-id"])).toEqual(["review"]);
    expect(text("edit-state-refused")).toBe("review is an approval, and a decision can't be edited: replay from the step before it to decide again.");
  });
  it("shows only the reason, no editor, when the checkpoint's only finished node is a decision", () => {
    selected = runFromView(view([step("input", "input", 0), step("hold", "wait")], { nodes: { hold: {} }, state: shared }));
    mount();
    expect(controls(host!.tree, "state-json")).toHaveLength(0);
    expect(controls(host!.tree, "edit-state-save")).toHaveLength(0);
    expect(text("edit-state-refused")).toContain("hold is a wait for input, and a decision can't be edited");
  });
});

describe("the fork's result reads as fields, not a JSON dump", () => {
  const after = { input: { topic: "x" }, nodes: { draft: { content: "Edited note.", runtimeRunId: "workflow_run_secret" } }, state: { title: "Edited title", notes: ["Seed note.", "added by hand"] } };
  async function saved() {
    h.fetch.mockResolvedValue(new Response(JSON.stringify(result(after)), { status: 201 }));
    mount(); click(host!, "edit-state-as-json"); change(host!, "state-json", '{"content":"Edited note."}'); click(host!, "edit-state-save"); await host!.settle();
  }
  it("shows the state as labelled rows with the raw JSON behind a Raw button", async () => {
    await saved();
    const markup = html();
    expect(markup).toContain("State after the fork");
    expect(markup).toContain('data-testid="edit-state-after"');
    expect(markup).toContain("<dt>title</dt>");
    expect(markup).not.toContain("<pre class=\"json-field\"");
    expect(renderToStaticMarkup(<>{controls(host!.tree, "edit-state-after")}</>)).not.toContain("workflow_run_secret");
    expect(text("edit-state-after-raw")).toBe("Raw");
    expect(prop("edit-state-after-raw", "aria-expanded")).toBe(false);
    click(host!, "edit-state-after-raw");
    expect(renderToStaticMarkup(<>{controls(host!.tree, "edit-state-after")}</>)).toContain("workflow_run_secret");
    expect(html()).toContain('<pre class="json-field" tabindex="0" aria-label="State after the fork">');
  });
  it("keeps Continue and Open run after the state", async () => {
    await saved();
    const markup = html();
    expect(markup.indexOf('data-testid="edit-state-after"')).toBeGreaterThan(0);
    expect(markup.indexOf('data-testid="edit-state-after"')).toBeLessThan(markup.indexOf('data-testid="edit-state-continue"'));
  });
  it("lets the result wrap at phone width: one column of values, wrapped text, no sideways scroll", async () => {
    const { readFileSync } = await import("node:fs");
    const css = readFileSync(new URL("../fork/fork-result.css", import.meta.url), "utf8");
    expect(css).toMatch(/@media \(max-width: 640px\)[^{]*\{[^}]*\.fork-stage \.field-diff-values\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    expect(css).toMatch(/\.fork-stage pre[^{]*\{[^}]*overflow-wrap:\s*anywhere/);
    expect(css).toMatch(/\.fork-stage\s*\{[^}]*min-width:\s*0/);
    expect(readFileSync(new URL("./EditStateDrawer.tsx", import.meta.url), "utf8")).toContain('import "../fork/fork-result.css"');
  });
});

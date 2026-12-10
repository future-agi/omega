// @vitest-environment jsdom
// Opening Edit state, from the run drawer or from a saved point in Thread state history, brings the editor into view
// and puts the focus in its first value, so it is not left below the fold with the focus on the button that opened it.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioCheckpoint, type StudioCheckpointState, type StudioEntry, type StudioRunView } from "@omega/studio-protocol/client";
import { EditStateDrawer } from "./EditStateDrawer.js";
import { ThreadHistoryDrawer } from "../threads/ThreadHistoryDrawer.js";
import { runFromView } from "../run/run-model.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({ fetch: vi.fn<typeof fetch>(), close: vi.fn(), navigate: vi.fn() }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 1, gate: { kind: "ready" } }), useLive: () => true }));
vi.mock("../router/useRoute.js", () => ({ useRoute: () => [{ kind: "home" }, h.navigate] }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 1 }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ project: { threads: { "thread-one": { lastRunId: "run-1", lastRunStatus: "paused" } } } }) }));
vi.mock("../app/hooks.js", async (original) => ({ ...await original<typeof import("../app/hooks.js")>(), useMediaQuery: () => false }));
vi.mock("../fork/JsonEditor.js", () => ({ JsonEditor: ({ initial, label, onChange }: import("../fork/JsonEditor.js").JsonEditorProps) =>
  <textarea data-testid="state-json" aria-label={label} defaultValue={initial} onChange={(event) => onChange(event.target.value)} /> }));

const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: (input, init) => h.fetch(input, init) });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api) };
const entry: StudioEntry = {
  id: "entry", label: "Entry", kind: "workflow", source: { module: "./entry.ts", export: "default" }, status: "ready",
  loadError: null, runnable: true, default: true, fingerprint: "sha256:fixture"
};
const checkpoint: StudioCheckpoint = {
  id: "cp-1", superstep: 0, phase: "after_superstep", createdAt: "2026-11-16T00:00:00Z", completedNodeIds: ["counter"],
  scheduledNodeIds: ["next"], nextNodeIds: ["next"], matchedEdgeIds: [], state: { nodes: { counter: { count: 1, note: "hi" } } }
};
const view: StudioRunView = {
  id: "run-1", workflowId: "entry", traceId: "trace", entryId: "entry", threadId: "thread-one", status: "paused",
  createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:01Z", startedAt: "2026-11-16T00:00:00Z", endedAt: null,
  output: null, supersteps: 1, checkpoints: [checkpoint],
  steps: [{ nodeId: "counter", kind: "tool", status: "succeeded", superstep: 0, startedAt: "2026-11-16T00:00:00Z", endedAt: "2026-11-16T00:00:01Z", input: null, output: { count: 1 } }]
};
const saved: StudioCheckpointState = { runId: "run-1", threadId: "thread-one", checkpoint };
const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

let root: Root | undefined, container: HTMLElement | undefined;
const scrolled = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  Element.prototype.scrollIntoView = function (this: Element, options?: boolean | ScrollIntoViewOptions) { scrolled(this, options); };
  h.fetch.mockImplementation(async (input) => {
    const url = String(input);
    if (url.includes("/history")) return json({ order: "newest_first", items: [saved], before: null });
    if (url.endsWith("/studio/v1/entries/entry")) return json(entry);
    if (url.endsWith("/studio/v1/runs/run-1")) return json(view);
    return new Response(JSON.stringify({ error: { code: "not_found", message: url } }), { status: 404 });
  });
  container = document.createElement("div"); document.body.append(container);
});
afterEach(() => { act(() => root?.unmount()); root = undefined; container?.remove(); });

async function settle() { for (let pass = 0; pass < 10; pass++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); }
function opener(): HTMLButtonElement {
  const button = document.createElement("button"); document.body.append(button); button.focus();
  return button;
}
function expectEditorInViewAndFocused() {
  expect(document.activeElement?.getAttribute("data-testid"), "the editor's first value field takes the focus").toBe("state-field-count");
  const editors = scrolled.mock.calls.map(([element]) => element as Element).filter((element) => element.contains(document.activeElement));
  expect(editors.length, "the editor holding that field is scrolled into view").toBeGreaterThan(0);
}

describe("Edit state on open", () => {
  it("brings the editor into view and focuses its first field, in the run drawer and in a history saved point", async () => {
    const button = opener();
    root = createRoot(container!);
    act(() => root!.render(<EditStateDrawer close={h.close} entryId="entry" runId="run-1" run={runFromView(view)} threadId="thread-one" focus={undefined} />));
    await settle();
    expectEditorInViewAndFocused();
    act(() => root!.unmount()); button.remove();

    scrolled.mockClear();
    root = createRoot(container!);
    act(() => root!.render(<ThreadHistoryDrawer close={h.close} entryId="entry" runId="run-1" run={runFromView(view)} threadId="thread-one" focus={undefined} />));
    await settle();
    const edit = container!.querySelector<HTMLButtonElement>("[data-testid='thread-history-edit-state']");
    expect(edit, "a saved point offers its editor").not.toBeNull();
    edit!.focus();
    act(() => edit!.click());
    await settle();
    expectEditorInViewAndFocused();
  });
  it("leaves the focus on the step picker when another step is chosen", async () => {
    const two: StudioRunView = { ...view, checkpoints: [{ ...checkpoint, completedNodeIds: ["counter", "other"], state: { nodes: { counter: { count: 1 }, other: { label: "x" } } } }],
      steps: [...view.steps, { ...view.steps[0]!, nodeId: "other", output: { label: "x" } }] };
    root = createRoot(container!);
    act(() => root!.render(<EditStateDrawer close={h.close} entryId="entry" runId="run-1" run={runFromView(two)} threadId="thread-one" focus={undefined} />));
    await settle();
    const picker = () => container!.querySelector<HTMLSelectElement>("[data-testid='edit-state-node']")!;
    expect(picker().options.length, "two steps to choose from").toBe(2);
    picker().focus(); scrolled.mockClear();
    act(() => { picker().value = "other"; picker().dispatchEvent(new Event("change", { bubbles: true })); });
    await settle();
    expect(container!.querySelector("[data-testid='state-field-label']"), "the chosen step's values show").not.toBeNull();
    expect(document.activeElement?.getAttribute("data-testid"), "the step picker keeps the focus").toBe("edit-state-node");
    expect(scrolled, "the editor does not jump").not.toHaveBeenCalled();
  });
});

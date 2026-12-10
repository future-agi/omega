// @vitest-environment jsdom
// The bridge state-edit fork panel says each channel's update is the value the app's own reducer receives and that the
// reducer is applied on save: Studio does not imitate the reducer, and the checkpoint's current value stays visible.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioEntry, type StudioGraphDocument, type StudioRunView } from "@omega/studio-protocol/client";
import type { PanelProps } from "../app/registry.js";
import { runFromView } from "../run/run-model.js";
import { ForkPanel } from "./ForkPanel.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const held = vi.hoisted(() => ({ entry: {} as Record<string, unknown>, loading: false, fork: vi.fn(), previewFork: vi.fn() }));
vi.mock("../app/hooks.js", async (original) => ({
  ...await original<typeof import("../app/hooks.js")>(),
  useLoad: () => held.loading ? { state: "loading" } : ({ state: "ready", value: { id: "graph", kind: "bridge", ...held.entry } as unknown as StudioEntry })
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...await original<typeof import("../connection/ConnectionProvider.js")>(),
  useConnection: () => ({ connection: { call: <T,>(request: (api: unknown) => T): T => request({ fork: held.fork, previewFork: held.previewFork }) } })
}));
vi.mock("../run/PanelFrame.js", () => ({ PanelFrame: ({ children }: { children: unknown }) => <section>{children as never}</section> }));

const graph = { nodes: [{ id: "agent", kind: "agent", label: null }, { id: "tools", kind: "tool", label: null }], edges: [] } as unknown as StudioGraphDocument;
// A real bridge run's shape: ONE superstep for every step (adapter events.ts), so only the parent checkpoint's `next` says
// who wrote a checkpoint. c0 is the input (next: agent); c1 is after agent (next: tools); c2 is after tools.
const cp = (id: string, phase: string, completedNodeIds: string[], nextNodeIds: string[], values: unknown = {}) =>
  ({ id, phase, superstep: 0, createdAt: "", completedNodeIds, scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds, state: { values, nodes: {} } });
const view = {
  id: "run_1", status: "succeeded", threadId: "t1", entryId: "graph",
  steps: [{ nodeId: "agent", kind: "agent", status: "succeeded", superstep: 0, output: { messages: [] } },
    { nodeId: "tools", kind: "tool", status: "succeeded", superstep: 0, output: {} }],
  checkpoints: [
    cp("c0", "after_superstep", [], ["agent"], { messages: ["hi"], count: 1 }),
    cp("c1", "after_superstep", [], ["tools"], { messages: ["hi", "ai"], count: 1 }),
    cp("c2", "after_superstep", [], [], { messages: ["hi", "ai"], count: 2 }),
    cp("c3", "finished", [], [])
  ]
} as unknown as StudioRunView;

let root: Root;
let host: HTMLElement;
const openRun = vi.fn();
const CAPABLE = { bridgeStateEditContinue: true };

function mount(nodeId: string | null = "agent", shown: StudioRunView = view, index = 0): void {
  const props = {
    selection: { kind: "fork", index, nodeId: nodeId ?? undefined }, entryId: "graph", graph, runId: "run_1", run: runFromView(shown), stepIndex: undefined, tab: undefined,
    selectTab: () => undefined, readOnly: false, onRun: () => undefined, runNote: undefined, close: () => undefined, openRun
  } as unknown as PanelProps;
  act(() => { root.render(<ForkPanel {...props} />); });
}
const q = <T extends HTMLElement>(id: string) => host.querySelector<T>(`[data-testid="${id}"]`);
const all = <T extends HTMLElement>(id: string) => [...host.querySelectorAll<T>(`[data-testid="${id}"]`)];
function type(field: HTMLInputElement | HTMLTextAreaElement, text: string): void {
  const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!;
  act(() => { set.call(field, text); field.dispatchEvent(new Event("input", { bubbles: true })); });
}
const click = (id: string) => act(() => { q<HTMLButtonElement>(id)!.click(); });
const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); };

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  held.entry = { ...CAPABLE }; held.loading = false;
  held.fork.mockReset(); held.previewFork.mockReset(); openRun.mockReset();
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe("the bridge state edit names what a channel update does", () => {
  it("says the update is added through the app's reducer on save and shows the channel's current value", () => {
    mount();
    const note = q("fork-state-reducer-note");
    expect(note, "a note beside the channel rows").not.toBeNull();
    expect(note!.textContent).toContain("applied by the app's reducer on save");
    expect(q("fork-state-current")!.textContent).toContain("hi");
  });
  it("still sends the update unchanged", async () => {
    held.fork.mockResolvedValue({ run: { id: "run_2", threadId: "t1" }, plan: {} });
    mount(); type(q<HTMLTextAreaElement>("fork-state-update")!, '["more"]'); click("fork-confirm"); await flush();
    expect(held.fork.mock.calls[0]![1]).toMatchObject({ patch: { state: [{ channel: "messages", update: ["more"] }] } });
  });
});

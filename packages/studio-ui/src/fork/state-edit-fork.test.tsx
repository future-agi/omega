// @vitest-environment jsdom
// The fork panel of a LangGraph bridge entry that applies state edits natively (the entry view's capability flag): state
// edits only, one row per channel, a "Step to edit" select, the fork sent with `patch.state` and `asNode`; a channel twice is
// refused before sending; the server's refusals are shown in its words. Without the flag the panel is the Omega workflow's,
// unchanged. Real panel and hooks on jsdom; the entry read and the connection are stubbed.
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

describe("the fork panel of a capable LangGraph bridge entry", () => {
  it("sends {checkpointId, patch: {state: [{channel, update}]}, asNode} and opens the new run", async () => {
    held.fork.mockResolvedValue({ run: { id: "run_2", threadId: "t1" }, plan: {} });
    mount();
    expect(q<HTMLInputElement>("fork-state-channel")!.value).toBe("messages");
    type(q<HTMLTextAreaElement>("fork-state-update")!, '["changed"]');
    click("fork-confirm");
    await flush();
    expect(held.fork).toHaveBeenCalledTimes(1);
    expect(held.fork).toHaveBeenCalledWith("run_1", { checkpointId: "c0", patch: { state: [{ channel: "messages", update: ["changed"] }] }, asNode: "__start__" }, { background: true });
    expect(openRun).toHaveBeenCalledWith("run_2", "t1");
  });

  it("keeps the edited channel before and after for the fork's lineage note, once the answer holds the edit", async () => {
    const { forgetStateEdits, stateEditOf } = await import("./state-edit-record.js");
    forgetStateEdits();
    held.fork.mockResolvedValue({ run: { id: "run_3", threadId: "t1", checkpoints: [cp("e0", "after_superstep", [], ["agent"], { messages: ["changed"], count: 1 })] }, plan: {} });
    mount();
    type(q<HTMLTextAreaElement>("fork-state-update")!, '["changed"]');
    click("fork-confirm");
    await flush();
    expect(stateEditOf("run_3")).toEqual({ before: { messages: ["hi"] }, after: { messages: ["changed"] } });
    held.fork.mockResolvedValue({ run: { id: "run_4", threadId: "t1", checkpoints: [cp("e1", "after_superstep", [], ["agent"], { messages: ["hi"], count: 1 })] }, plan: {} });
    mount("tools");
    click("fork-confirm");
    await flush();
    expect(stateEditOf("run_4")).toBeUndefined();
  });

  it("a real bridge run (one superstep) defaults the step to edit to the parent's next, not the clicked node", async () => {
    // Every step has superstep 0, so the superstep names nobody. c2's parent c1 scheduled tools next, so tools wrote c2,
    // though the person clicked agent; c1's parent c0 scheduled agent, so agent wrote c1, though they clicked tools.
    held.fork.mockResolvedValue({ run: { id: "run_2", threadId: "t1" }, plan: {} });
    mount("agent", view, 2);
    expect(q<HTMLSelectElement>("fork-as-node")!.value).toBe("tools");
    click("fork-confirm");
    await flush();
    expect(held.fork.mock.calls[0]![1]).toMatchObject({ checkpointId: "c2", asNode: "tools" });
    act(() => root.unmount()); root = createRoot(host);
    mount("tools", view, 1);
    expect(q<HTMLSelectElement>("fork-as-node")!.value).toBe("agent");
  });

  it("the fork panel defaults the step to edit to __start__ at the input checkpoint", async () => {
    held.fork.mockResolvedValue({ run: { id: "run_2", threadId: "t1" }, plan: {} });
    mount("tools", view, 0);
    const select = q<HTMLSelectElement>("fork-as-node")!;
    expect(select.value).toBe("__start__");
    expect([...select.options].find((option) => option.value === "__start__")!.textContent).toBe("Input");
    click("fork-confirm");
    await flush();
    expect(held.fork.mock.calls[0]![1]).toMatchObject({ checkpointId: "c0", asNode: "__start__" });
  });

  it("a later checkpoint does not offer Input (__start__)", () => {
    mount("agent", view, 2);
    const values = [...q<HTMLSelectElement>("fork-as-node")!.options].map((option) => option.value);
    expect(values).not.toContain("__start__");
    expect(values).toContain("tools");
    expect(values).toContain("agent");
  });

  it("after an interrupt and resume, the fork panel's writer of the first new checkpoint is the last real checkpoint's next, not the waiting terminal's", () => {
    // The adapter's list: mapped c0, mapped c1, the first run's synthetic waiting terminal (no SDK checkpoint, next hard-coded
    // ["agent"]), then the resume's mapped c2. Mapped checkpoints carry completedNodeIds [] and an SDK checkpoint.
    const sdk = { bridge: { sdkCheckpoint: { checkpointId: "sdk", threadId: "t1", checkpointNs: "" } } };
    const mapped = (id: string, nextNodeIds: string[]) => ({ ...cp(id, "after_superstep", [], nextNodeIds, { messages: ["hi"] }), state: { values: { messages: ["hi"] }, nodes: {}, ...sdk } });
    const resumed = { ...view, checkpoints: [mapped("c0", ["agent"]), mapped("c1", ["tools"]), cp("w", "waiting", [], ["agent"]), mapped("c2", [])] } as unknown as StudioRunView;
    mount("agent", resumed, 3);
    expect(q<HTMLSelectElement>("fork-as-node")!.value).toBe("tools");
  });

  it("falls back to the clicked node when the parent's next cannot say", () => {
    const unsaid = { ...view, checkpoints: [cp("c0", "after_superstep", [], []), cp("c1", "after_superstep", [], [])] } as unknown as StudioRunView;
    act(() => root.unmount()); root = createRoot(host);
    mount("tools", unsaid, 1);
    expect(q<HTMLSelectElement>("fork-as-node")!.value).toBe("tools");
  });

  it("the panel waits for the entry before choosing the editor", () => {
    held.loading = true;
    mount();
    expect(q("fork-entry-loading")!.textContent).toBe("Loading…");
    expect(q("fork-state-row")).toBeNull();
    expect(host.querySelector('[data-mode="fork"]')).toBeNull();
    held.loading = false;
    mount();
    expect(q("fork-entry-loading")).toBeNull();
    expect(q("fork-state-row")).not.toBeNull();
  });

  it("lets the person pick another graph node as the step to edit", async () => {
    held.fork.mockResolvedValue({ run: { id: "run_2", threadId: "t1" }, plan: {} });
    mount();
    const select = q<HTMLSelectElement>("fork-as-node")!;
    expect(select.value).toBe("__start__");
    expect([...select.options].map((option) => option.value).sort()).toEqual(["__start__", "agent", "tools"]);
    const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
    act(() => { set.call(select, "tools"); select.dispatchEvent(new Event("change", { bubbles: true })); });
    click("fork-confirm");
    await flush();
    expect(held.fork.mock.calls[0]![1]).toMatchObject({ asNode: "tools" });
  });

  it("refuses a duplicate channel before sending, with one plain line", () => {
    mount();
    click("fork-state-add");
    type(all<HTMLInputElement>("fork-state-channel")[1]!, "messages");
    click("fork-confirm");
    expect(held.fork).not.toHaveBeenCalled();
    const problem = q("fork-state-problem")!;
    expect(problem.getAttribute("role")).toBe("alert");
    expect(problem.textContent).toBe("Each channel can be edited once: messages is in two rows.");
  });

  it("offers no node-edit controls, and says why in one line", () => {
    mount();
    expect(q("fork-preview")).toBeNull();
    expect(host.querySelector('[aria-label="Edit"]')).toBeNull();
    expect(q("fork-bridge-note")!.textContent).toContain("only its state can be edited");
  });

  it.each([
    "A bridge graph's nodes are its own Python code; edit state instead",
    "This bridge process is older and cannot apply state edits; upgrade the omega_bridge package"
  ])("shows the server's words for the 409: %s", async (message) => {
    held.fork.mockRejectedValue(new StudioClientError(409, "checkpoint_not_forkable", message));
    mount();
    click("fork-confirm");
    await flush();
    expect(q("fork-state-problem")!.textContent).toBe(message);
    expect(openRun).not.toHaveBeenCalled();
  });
});

describe("without the capability flag", () => {
  it("the panel keeps today's node edit, with no state rows", () => {
    held.entry = {};
    mount();
    expect(q("fork-state-row")).toBeNull();
    expect(q("fork-bridge-note")).toBeNull();
    expect(host.querySelector('[data-mode="fork"]')).not.toBeNull();
  });

  it("an Omega workflow fork is unchanged: a replay panel stays a replay even for a capable entry", () => {
    held.previewFork.mockReturnValue(new Promise(() => undefined));
    mount(null);
    expect(q("fork-state-row")).toBeNull();
    expect(host.querySelector('[data-mode="replay"]')).not.toBeNull();
  });
});

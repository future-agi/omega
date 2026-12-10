// @vitest-environment jsdom
// The replay preview (Replay from here, an Omega workflow entry) when another run holds the conversation (grade B S7): the
// server refuses the dry run with 409 thread_busy, and the preview says it for people, "Another run on this chat is
// waiting to start" (or "... is running"), with Open run, Stop it (cancels the blocking run, then the preview is read
// again) and Copy reference (the ids on the clipboard only), never "Something went wrong: Thread thread_…". And the
// preview's Reason field has its own accessible name (grade B S3): a label tied to the input by id. Real panel and
// hooks on jsdom; the entry read and the connection are stubbed. Not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioEntry, type StudioForkPlan, type StudioGraphDocument, type StudioRunView } from "@omega/studio-protocol/client";
import type { PanelProps } from "../app/registry.js";
import { runFromView } from "../run/run-model.js";
import { ForkPanel } from "./ForkPanel.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const held = vi.hoisted(() => ({ fork: vi.fn(), previewFork: vi.fn(), cancel: vi.fn() }));
vi.mock("../app/hooks.js", async (original) => ({
  ...await original<typeof import("../app/hooks.js")>(),
  useLoad: () => ({ state: "ready", value: { id: "support", kind: "workflow" } as unknown as StudioEntry })
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...await original<typeof import("../connection/ConnectionProvider.js")>(),
  useConnection: () => ({ connection: { call: <T,>(request: (api: unknown) => T): T => request({ fork: held.fork, previewFork: held.previewFork, cancel: held.cancel }) } })
}));
vi.mock("../run/PanelFrame.js", () => ({ PanelFrame: ({ children }: { children: unknown }) => <section>{children as never}</section> }));

const graph = { nodes: [{ id: "input", localId: "input", kind: "input", label: null }, { id: "answer", localId: "answer", kind: "agent", label: "Answer" }], edges: [] } as unknown as StudioGraphDocument;
const cp = (id: string, superstep: number, next: string[]) =>
  ({ id, phase: "after_superstep", superstep, createdAt: "", completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: next, state: { nodes: {} } });
const view = {
  id: "run_1", status: "succeeded", threadId: "thread_a", entryId: "support",
  steps: [{ nodeId: "input", kind: "input", status: "succeeded", superstep: 0, output: "Where is order 42?" },
    { nodeId: "answer", kind: "agent", status: "succeeded", superstep: 1, output: "echo" }],
  checkpoints: [cp("c0", 0, ["answer"]), cp("c1", 1, [])]
} as unknown as StudioRunView;
const plan = {
  kind: "replay", checkpointId: "c0", step: 1, frontier: ["answer"], wasFrontier: ["answer"], inheritedNodeIds: ["input"], editedNodeIds: [],
  willRun: ["answer"], nowUnreachable: [], inheritedDecisions: [], droppedDecisions: [], drift: { status: "none", nodeIds: [] }
} as unknown as StudioForkPlan;
const busy = (kind: "waiting" | "running") => new StudioClientError(409, "thread_busy",
  "Thread thread_a has a run executing or waiting to start (workflow_run_9)", { threadId: "thread_a", runIds: ["workflow_run_9"], busy: kind });

let root: Root;
let host: HTMLElement;
const openRun = vi.fn();
const copied = vi.fn<(text: string) => Promise<void>>();

async function mount(): Promise<void> {
  const props = {
    selection: { kind: "fork", index: 0, nodeId: undefined }, entryId: "support", graph, runId: "run_1", run: runFromView(view), stepIndex: undefined, tab: undefined,
    selectTab: () => undefined, readOnly: false, onRun: () => undefined, runNote: undefined, close: () => undefined, openRun
  } as unknown as PanelProps;
  await act(async () => { root.render(<ForkPanel {...props} />); });
  await flush();
}
const q = <T extends HTMLElement>(id: string) => host.querySelector<T>(`[data-testid="${id}"]`);
const flush = async () => { for (let turn = 0; turn < 4; turn++) await act(async () => { await Promise.resolve(); }); };
const press = async (id: string) => { await act(async () => { q<HTMLButtonElement>(id)!.click(); }); await flush(); };

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  held.fork.mockReset(); held.previewFork.mockReset(); held.cancel.mockReset(); openRun.mockReset();
  copied.mockReset(); copied.mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText: copied }, configurable: true });
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe("the replay preview while another run holds the conversation", () => {
  it("says another run on this chat is waiting to start, offers Open run, Stop it and Copy reference, and shows no id", async () => {
    held.previewFork.mockRejectedValue(busy("waiting"));
    await mount();
    const preview = q("fork-preview-lines")!;
    expect(preview.textContent).toContain("Another run on this chat is waiting to start");
    expect(preview.textContent).not.toContain("Something went wrong");
    expect(host.textContent).not.toContain("workflow_run_9");
    expect(host.textContent).not.toContain("thread_a");
    expect(q("thread-busy-open")!.textContent).toBe("Open run");
    expect(q("thread-busy-stop")!.textContent).toBe("Stop it");
    expect(q("thread-busy-copy")!.textContent).toContain("Copy reference");
    // No Replay button while it is refused.
    expect(q("fork-confirm")).toBeNull();
  });

  it("says it is running when the blocking run executes", async () => {
    held.previewFork.mockRejectedValue(busy("running"));
    await mount();
    expect(q("fork-preview-lines")!.textContent).toContain("Another run on this chat is running");
  });

  it("Open run opens the blocking run on its conversation", async () => {
    held.previewFork.mockRejectedValue(busy("waiting"));
    await mount();
    await press("thread-busy-open");
    expect(openRun).toHaveBeenCalledWith("workflow_run_9", "thread_a");
  });

  it("Stop it cancels the blocking run and reads the preview again", async () => {
    held.previewFork.mockRejectedValueOnce(busy("waiting")).mockResolvedValue({ plan });
    held.cancel.mockResolvedValue({ id: "workflow_run_9", status: "cancelled" });
    await mount();
    await press("thread-busy-stop");
    expect(held.cancel).toHaveBeenCalledWith("workflow_run_9");
    expect(held.previewFork).toHaveBeenCalledTimes(2);
    expect(host.textContent).not.toContain("Another run on this chat");
    expect(q("fork-confirm")).not.toBeNull();
  });

  it("Copy reference puts the conversation and run ids on the clipboard", async () => {
    held.previewFork.mockRejectedValue(busy("waiting"));
    await mount();
    await press("thread-busy-copy");
    expect(copied).toHaveBeenCalledTimes(1);
    expect(copied.mock.calls[0]![0]).toContain("thread_a");
    expect(copied.mock.calls[0]![0]).toContain("workflow_run_9");
  });
});

describe("the replay preview's Reason field", () => {
  it("has a label tied to it by id, so the field is named Reason (optional)", async () => {
    held.previewFork.mockResolvedValue({ plan });
    await mount();
    const field = q<HTMLInputElement>("fork-reason")!;
    expect(field.id).not.toBe("");
    const label = [...host.querySelectorAll<HTMLLabelElement>("label")].find((item) => item.htmlFor === field.id);
    expect(label?.textContent?.replace(/\s+/g, " ").trim()).toBe("Reason (optional)");
  });
});

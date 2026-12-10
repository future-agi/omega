// @vitest-environment jsdom
// "Rerun from here" in a LangGraph bridge entry's Chat view: one quiet action on each message that has a checkpoint to replay
// from, only where the entry takes replays; it replays (never edits), follows the new run, and says a refusal in one line.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioEntry, type StudioEntrySchemas, type StudioProjectState, type StudioRunView } from "@omega/studio-protocol/client";
import type { GraphRoute } from "../router/routes.js";
import { BridgeChatScreen } from "./BridgeChatScreen.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const held = vi.hoisted(() => ({
  project: { runs: {}, threads: {}, interrupts: {} } as StudioProjectState,
  run: undefined as unknown, fork: vi.fn()
}));

vi.mock("../app/hooks.js", async (original) => ({
  ...await original<typeof import("../app/hooks.js")>(),
  useLoad: (key: string) => {
    if (key.startsWith("bridge-chat-entry:")) return { state: "ready", value: { id: "graph", kind: "bridge", framework: "langgraph", label: "Graph" } as unknown as StudioEntry };
    if (key.startsWith("bridge-chat-schemas:")) {
      return { state: "ready", value: { protocol: "studio-schemas/1", entryId: "graph", output: null, state: null, tools: [],
        input: { source: "manifest", schema: { type: "object", properties: { messages: { type: "array" } } } } } as unknown as StudioEntrySchemas };
    }
    return { state: "ready", value: held.run };
  }
}));
vi.mock("../changes/ProjectProvider.js", async (original) => ({
  ...await original<typeof import("../changes/ProjectProvider.js")>(),
  useProject: () => ({ project: held.project, version: 0, live: true })
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...await original<typeof import("../connection/ConnectionProvider.js")>(),
  useConnection: () => ({ connection: { call: <T,>(request: (api: unknown) => T): T => request({ fork: held.fork }) } })
}));
vi.mock("../app/EntryView.js", async (original) => ({
  ...await original<typeof import("../app/EntryView.js")>(),
  EntryView: () => <div data-testid="entry-view-stub" />
}));

const human = { type: "human", content: "hi", id: "m1" };
const ai = { type: "ai", content: "hello", id: "m2" };
const sdk = (id: string) => ({ threadId: "thread_1", checkpointNs: "", checkpointId: id });
const checkpoint = (id: string, messages: unknown[], sdkCheckpoint: unknown = sdk(`sdk-${id}`)) => ({
  id, phase: "after_superstep", superstep: 0, createdAt: "", completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: ["agent"],
  state: { values: { messages }, bridge: { entryId: "graph", ...(sdkCheckpoint === null ? {} : { sdkCheckpoint }) } }
});
const runView = (checkpoints: unknown[], status = "succeeded"): StudioRunView => ({
  id: "run_1", workflowId: "bridge", traceId: "t", status, createdAt: "", updatedAt: "", startedAt: "", endedAt: null,
  output: { messages: [human, ai] } as StudioRunView["output"], supersteps: 1, steps: [], checkpoints: checkpoints as StudioRunView["checkpoints"],
  threadId: "thread_1", entryId: "graph"
} as StudioRunView);

let root: Root;
let host: HTMLElement;
const navigate = vi.fn();

function mount(over: Partial<GraphRoute> = {}): void {
  const route = { kind: "thread", threadId: "thread_1", runId: "run_1", xray: 0, view: "transcript", ...over } as GraphRoute;
  act(() => { root.render(<BridgeChatScreen entryId="graph" route={route} navigate={navigate} theme="light" onThreadChange={() => undefined} />); });
}
const buttons = () => [...host.querySelectorAll<HTMLButtonElement>('[data-testid="chat-rerun"]')];
const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); };

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  held.project = { runs: { run_1: { status: "succeeded", attempt: 1 } }, threads: { thread_1: { lastRunId: "run_1" } }, interrupts: {} } as unknown as StudioProjectState;
  held.run = runView([checkpoint("c1", [human]), checkpoint("c2", [human, ai])]);
  held.fork.mockReset();
  navigate.mockReset();
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe("where Rerun from here is offered", () => {
  it("is one quiet action on each message that has a checkpoint, named for it", () => {
    mount();
    const items = [...host.querySelectorAll('[data-testid="chat-message"]')];
    expect(items).toHaveLength(2);
    expect(buttons().map((button) => [button.textContent, button.closest('[data-testid="chat-message"]') === null ? null : items.indexOf(button.closest('[data-testid="chat-message"]')!)]))
      .toEqual([["Rerun from here", 0], ["Rerun from here", 1]]);
    expect(buttons().every((button) => !button.disabled && button.type === "button")).toBe(true);
  });
  it("is on a message only where a checkpoint ends with it", () => {
    held.run = runView([checkpoint("c2", [human, ai])]);
    mount();
    expect(buttons()).toHaveLength(1);
    expect(host.querySelectorAll('[data-testid="chat-message"]')[1]!.querySelector('[data-testid="chat-rerun"]')).not.toBeNull();
  });
  it("shows nothing, and no disabled control, where the entry keeps no replayable checkpoint", () => {
    held.run = runView([checkpoint("c1", [human], null), checkpoint("c2", [human, ai], null)]);
    mount();
    expect(buttons()).toHaveLength(0);
    expect(host.textContent).not.toContain("Rerun");
  });
});

describe("Rerun from here, more exactly", () => {
  it("is not offered while the thread's run is answering (Send is Stop then), and comes back when it ends", () => {
    held.project = { runs: { run_1: { status: "running", attempt: 1 } }, threads: { thread_1: { lastRunId: "run_1" } }, interrupts: {} } as unknown as StudioProjectState;
    mount();
    expect(buttons()).toHaveLength(0);
  });
  // A replay moves the graph's native thread on from the pause; the pause's answer would then land on the replay's state.
  it.each(["waiting", "paused"] as const)("is not offered while the thread's newest run is %s at a pause, and comes back once it ends", (status) => {
    held.project = { runs: { run_1: { status: "succeeded", attempt: 1 }, run_2: { status, attempt: 1 } }, threads: { thread_1: { lastRunId: "run_2" } },
      interrupts: {} } as unknown as StudioProjectState;
    mount();
    expect(host.querySelectorAll('[data-testid="chat-message"]')).toHaveLength(2);
    expect(buttons()).toHaveLength(0);
    expect(host.textContent).not.toContain("Rerun");
    held.project = { runs: { run_1: { status: "succeeded", attempt: 1 }, run_2: { status: "succeeded", attempt: 2 } }, threads: { thread_1: { lastRunId: "run_2" } },
      interrupts: {} } as unknown as StudioProjectState;
    mount();
    expect(buttons()).toHaveLength(2);
  });
  it("is not offered on the shown run's own messages while that run waits at a pause", () => {
    held.project = { runs: { run_1: { status: "waiting", attempt: 1 } }, threads: { thread_1: { lastRunId: "run_1" } }, interrupts: {} } as unknown as StudioProjectState;
    held.run = runView([checkpoint("c1", [human]), checkpoint("c2", [human, ai])], "waiting");
    mount();
    expect(host.querySelectorAll('[data-testid="chat-message"]')).toHaveLength(2);
    expect(buttons()).toHaveLength(0);
  });
  it("names its message to a screen reader", () => {
    mount();
    expect(buttons().map((button) => button.getAttribute("aria-label")))
      .toEqual(["Rerun from here: message 1 of 2, your message, hi", "Rerun from here: message 2 of 2, reply, hello"]);
  });
  it("starts one rerun at a time across messages", () => {
    held.fork.mockReturnValue(new Promise(() => undefined));
    mount();
    act(() => { buttons()[0]!.click(); });
    act(() => { buttons()[1]!.click(); });
    expect(held.fork).toHaveBeenCalledTimes(1);
  });
});

describe("rerunning from a message", () => {
  it("replays the run from that message's checkpoint, with no edit, and follows the new run as the send box does", async () => {
    held.fork.mockResolvedValue({ run: { id: "run_2", threadId: "thread_1" } });
    mount();
    act(() => { buttons()[0]!.click(); });
    await flush();
    expect(held.fork).toHaveBeenCalledTimes(1);
    expect(held.fork).toHaveBeenCalledWith("run_1", { checkpointId: "c1" }, { background: true });
    expect(navigate).toHaveBeenCalledWith({ kind: "thread", threadId: "thread_1", runId: "run_2", xray: 0, view: "transcript" });
  });
  it("does not move the route back or speak when a rerun settles after the person moved to another thread", async () => {
    let settle!: (value: unknown) => void, fail!: (error: unknown) => void;
    held.fork.mockReturnValueOnce(new Promise((resolve) => { settle = resolve; }));
    mount();
    act(() => { buttons()[0]!.click(); });
    mount({ threadId: "thread_2", runId: "run_9" });
    settle({ run: { id: "run_2", threadId: "thread_1" } }); await flush();
    expect(navigate).not.toHaveBeenCalled();
    held.fork.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; }));
    mount();
    act(() => { buttons()[0]!.click(); });
    mount({ threadId: "thread_2", runId: "run_9" });
    fail(new StudioClientError(409, "checkpoint_not_forkable", "no")); await flush();
    expect(host.querySelector('[data-testid="chat-rerun-refusal"]')).toBeNull();
  });
  it("offers no rerun on the earlier run kept on screen while the route's newer run is read", () => {
    mount({ runId: "run_2" });
    expect(host.querySelector('[data-testid="bridge-chat"]')).not.toBeNull();
    expect(buttons()).toHaveLength(0);
  });
  it("does not start a second rerun while one is starting", async () => {
    held.fork.mockReturnValue(new Promise(() => undefined));
    mount();
    act(() => { buttons()[0]!.click(); });
    act(() => { buttons()[0]!.click(); });
    expect(held.fork).toHaveBeenCalledTimes(1);
  });
  it("says changed code in one line and offers Run with the current code, which replays acknowledging the drift", async () => {
    held.fork.mockRejectedValueOnce(new StudioClientError(409, "drift_not_acknowledged", "changed", { nodeIds: ["slow"] }));
    held.fork.mockResolvedValueOnce({ run: { id: "run_2", threadId: "thread_1" } });
    mount();
    act(() => { buttons()[1]!.click(); });
    await flush();
    expect(navigate).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="chat-rerun-refusal"]')!.textContent).toContain("slow changed since this turn");
    const current = host.querySelector<HTMLButtonElement>('[data-testid="chat-rerun-current"]')!;
    expect(current.textContent).toBe("Run with the current code");
    act(() => { current.click(); });
    await flush();
    expect(held.fork).toHaveBeenLastCalledWith("run_1", { checkpointId: "c2", acknowledgeDrift: true }, { background: true });
    expect(navigate).toHaveBeenCalledWith({ kind: "thread", threadId: "thread_1", runId: "run_2", xray: 0, view: "transcript" });
  });
  it("says any other refusal in one plain line, with no way around it", async () => {
    held.fork.mockRejectedValue(new StudioClientError(409, "checkpoint_not_forkable", "Studio does not hold a native SDK checkpoint"));
    mount();
    act(() => { buttons()[0]!.click(); });
    await flush();
    const line = host.querySelector('[data-testid="chat-rerun-refusal"]')!;
    expect(line.textContent).toBe("Can't fork: Studio does not hold a native SDK checkpoint");
    expect(host.querySelector('[data-testid="chat-rerun-current"]')).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
  });
});

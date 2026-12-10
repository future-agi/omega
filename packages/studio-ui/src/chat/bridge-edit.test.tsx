// @vitest-environment jsdom
// "Edit" on an earlier message of a LangGraph chat: offered on a person's message only where the entry view carries the
// state-edit flag (`bridgeStateEdit`, what the server's thread-state route takes); "Send edited" writes the message again
// (same id, edited content) through the thread-state route at the checkpoint where it is the last message, as the node
// that wrote it, then continues the new paused run and opens its chat. The run it came from is not touched; a refusal is
// in words, as an alert.
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioEntry, type StudioEntrySchemas, type StudioProjectState, type StudioRunView } from "@omega/studio-protocol/client";
import type { GraphRoute } from "../router/routes.js";
import { BridgeChatScreen } from "./BridgeChatScreen.js";
import { STATE_EDIT_FIELD, STATE_EDIT_VALUE } from "./bridge-edit.js";
import { publishDeploymentStop } from "../deployment/stop-state.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NATIVE = { [STATE_EDIT_FIELD]: STATE_EDIT_VALUE };

const held = vi.hoisted(() => ({
  project: { runs: {}, threads: {}, interrupts: {} } as StudioProjectState,
  entry: {} as Record<string, unknown>,
  run: undefined as unknown, fork: vi.fn(), updateThreadState: vi.fn(), continueRun: vi.fn(), sendChatMessage: vi.fn()
}));

vi.mock("../app/hooks.js", async (original) => ({
  ...await original<typeof import("../app/hooks.js")>(),
  useLoad: (key: string) => {
    if (key.startsWith("bridge-chat-entry:")) {
      return { state: "ready", value: { id: "graph", kind: "bridge", framework: "langgraph", label: "Graph", ...held.entry } as unknown as StudioEntry };
    }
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
  useConnection: () => ({ connection: { call: <T,>(request: (api: unknown) => T): T => request({ fork: held.fork, updateThreadState: held.updateThreadState, continueRun: held.continueRun, sendChatMessage: held.sendChatMessage }) } })
}));
vi.mock("../app/EntryView.js", async (original) => ({
  ...await original<typeof import("../app/EntryView.js")>(),
  EntryView: () => <div data-testid="entry-view-stub" />
}));

const human = { type: "human", content: "hi", id: "m1" };
const ai = { type: "ai", content: "hello", id: "m2" };
const human2 = { type: "human", content: "and you?", id: "m3" };
const ai2 = { type: "ai", content: "fine", id: "m4" };
const checkpoint = (id: string, messages: unknown[], nextNodeIds: string[] = ["agent"], completedNodeIds: string[] = [], superstep = 0) => ({
  id, phase: "after_superstep", superstep, createdAt: "", completedNodeIds, scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds,
  state: { values: { messages }, bridge: { entryId: "graph", sdkCheckpoint: { threadId: "thread_1", checkpointNs: "", checkpointId: `sdk-${id}` } } }
});
const step = (nodeId: string, superstep: number, output: unknown = {}) => ({ nodeId, kind: "agent", status: "succeeded", superstep, startedAt: "", endedAt: "", input: null, output });
const runView = (checkpoints: unknown[], steps: unknown[] = []): StudioRunView => ({
  id: "run_1", workflowId: "bridge", traceId: "t", status: "succeeded", createdAt: "", updatedAt: "", startedAt: "", endedAt: null,
  output: { messages: [human, ai, human2, ai2] } as StudioRunView["output"], supersteps: 1, steps: steps as StudioRunView["steps"], checkpoints: checkpoints as StudioRunView["checkpoints"],
  threadId: "thread_1", entryId: "graph"
} as StudioRunView);

let root: Root;
let host: HTMLElement;
const navigate = vi.fn();

function mount(): void {
  const route = { kind: "thread", threadId: "thread_1", runId: "run_1", xray: 0, view: "transcript" } as GraphRoute;
  act(() => { root.render(<BridgeChatScreen entryId="graph" route={route} navigate={navigate} theme="light" onThreadChange={() => undefined} />); });
}
const messages = () => [...host.querySelectorAll<HTMLElement>('[data-testid="chat-message"]')];
const edits = () => [...host.querySelectorAll<HTMLButtonElement>('[data-testid="chat-edit"]')];
const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); };
function type(field: HTMLTextAreaElement, text: string): void {
  const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  act(() => { set.call(field, text); field.dispatchEvent(new Event("input", { bubbles: true })); });
}
function editSecondQuestion(text: string): void {
  const button = messages()[2]!.querySelector<HTMLButtonElement>('[data-testid="chat-edit"]')!;
  act(() => { button.click(); });
  type(host.querySelector<HTMLTextAreaElement>('[data-testid="chat-edit-text"]')!, text);
  act(() => { host.querySelector<HTMLButtonElement>('[data-testid="chat-edit-send"]')!.click(); });
}

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  held.project = { runs: { run_1: { status: "succeeded", attempt: 1 } }, threads: { thread_1: { lastRunId: "run_1" } }, interrupts: {} } as unknown as StudioProjectState;
  held.entry = { ...NATIVE };
  held.run = runView([checkpoint("c0", [], ["__start__"]), checkpoint("c1", [human]), checkpoint("c2", [human, ai], ["router"]), checkpoint("c3", [human, ai, human2]),
    checkpoint("c4", [human, ai, human2, ai2], [])]);
  held.fork.mockReset(); held.updateThreadState.mockReset(); held.continueRun.mockReset(); held.sendChatMessage.mockReset();
  publishDeploymentStop({ mode: null, served: false });
  navigate.mockReset();
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

const STARTED = { run: { id: "run_2", threadId: "thread_2" } };
const request = (messages: unknown[], checkpointId: string, asNode = "__start__") => ({ checkpointId, values: { messages }, asNode });

describe("Edit on an earlier message of a LangGraph chat", () => {
  it("offers Edit on each person's message only when the entry view carries the state-edit flag", () => {
    mount();
    expect(messages().map((item) => item.querySelector('[data-testid="chat-edit"]') !== null)).toEqual([true, false, true, false]);
    expect(edits().every((button) => button.textContent === "Edit" && !button.disabled && button.type === "button")).toBe(true);
  });

  it("offers no Edit without the flag, with another value, or with only the replay flag the old gate read", () => {
    held.entry = {};
    mount();
    expect(messages()).toHaveLength(4);
    expect(edits()).toHaveLength(0);
    held.entry = { [STATE_EDIT_FIELD]: "something-else" };
    mount();
    expect(edits()).toHaveLength(0);
    held.entry = { bridgeCheckpointReplay: "idle-root-sdk-v1" };
    mount();
    expect(edits()).toHaveLength(0);
    expect(host.textContent).not.toContain("Edit");
  });

  it("Send edited writes the thread state at the checkpoint where the message is last, keeping its id, then continues the new run and opens its chat", async () => {
    held.updateThreadState.mockResolvedValue(STARTED);
    held.continueRun.mockResolvedValue({});
    mount();
    editSecondQuestion("and how are you?");
    await flush();
    expect(held.updateThreadState).toHaveBeenCalledTimes(1);
    expect(held.updateThreadState).toHaveBeenCalledWith("thread_1", request([{ ...human2, content: "and how are you?" }], "c3", "router"));
    expect(held.continueRun).toHaveBeenCalledWith("run_2", {}, { background: true });
    expect(held.fork).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith({ kind: "thread", threadId: "thread_2", runId: "run_2", xray: 0, view: "transcript" });
  });

  it("asNode is the node that wrote the checkpoint, not a completed earlier node", async () => {
    // c3 is the checkpoint of superstep 2: router wrote it; gate finished earlier (it is still in completedNodeIds).
    held.run = runView([checkpoint("c1", [human], ["agent"], [], 0), checkpoint("c2", [human, ai], ["router"], ["gate"], 1), checkpoint("c3", [human, ai, human2], ["agent"], ["gate", "router"], 2),
      checkpoint("c4", [human, ai, human2, ai2], [], ["gate", "router", "agent"], 3)], [step("gate", 1), step("router", 2), step("agent", 3)]);
    held.updateThreadState.mockResolvedValue(STARTED);
    held.continueRun.mockResolvedValue({});
    mount();
    editSecondQuestion("changed");
    await flush();
    expect(held.updateThreadState).toHaveBeenCalledWith("thread_1", request([{ ...human2, content: "changed" }], "c3", "router"));
  });

  it("two writers in that superstep offer no Edit, with the plain line", () => {
    held.run = runView([checkpoint("c1", [human], ["agent"], [], 0), checkpoint("c2", [human, ai], ["a", "b"], ["a"], 1), checkpoint("c3", [human, ai, human2], ["agent"], ["a", "b"], 2)],
      [step("a", 2), step("b", 2)]);
    mount();
    const third = messages()[2]!;
    expect(third.querySelector('[data-testid="chat-edit"]')).toBeNull();
    expect(third.querySelector('[data-testid="chat-edit-unknown"]')!.textContent).toBe("Studio can't tell which step wrote this message, so it can't edit it here.");
    expect(messages()[0]!.querySelector('[data-testid="chat-edit"]')).not.toBeNull();
  });

  it("two writers where only one wrote messages: that one is the writer", async () => {
    held.run = runView([checkpoint("c1", [human], ["agent"], [], 0), checkpoint("c2", [human, ai], ["a", "b"], ["a"], 1), checkpoint("c3", [human, ai, human2], ["agent"], ["a", "b"], 2)],
      [step("a", 2, { count: 1 }), step("b", 2, { messages: [human2] })]);
    held.updateThreadState.mockResolvedValue(STARTED);
    held.continueRun.mockResolvedValue({});
    mount();
    editSecondQuestion("changed");
    await flush();
    expect(held.updateThreadState.mock.calls[0]![1]).toMatchObject({ asNode: "b", checkpointId: "c3" });
  });

  it("a real bridge run (one superstep for every step) picks the writer from the parent's next", async () => {
    // The adapter keeps ONE superstep for the whole run, so every step and checkpoint shares it: the writer of c3 is what c2 scheduled.
    held.run = runView([checkpoint("c1", [human], ["agent"], [], 0), checkpoint("c2", [human, ai], ["router"], ["agent"], 0), checkpoint("c3", [human, ai, human2], ["agent"], ["agent", "router"], 0)],
      [step("agent", 0), step("router", 0), step("other", 0)]);
    held.updateThreadState.mockResolvedValue(STARTED);
    held.continueRun.mockResolvedValue({});
    mount();
    editSecondQuestion("changed");
    await flush();
    expect(held.updateThreadState).toHaveBeenCalledWith("thread_1", request([{ ...human2, content: "changed" }], "c3", "router"));
  });

  it("the input checkpoint uses __start__", async () => {
    held.run = runView([checkpoint("c1", [human], ["agent"], [], 0), checkpoint("c2", [human, ai], ["router"], ["agent"], 0), checkpoint("c3", [human, ai, human2], ["agent"], ["agent", "router"], 0)],
      [step("agent", 0), step("router", 0)]);
    held.updateThreadState.mockResolvedValue(STARTED);
    held.continueRun.mockResolvedValue({});
    mount();
    act(() => { messages()[0]!.querySelector<HTMLButtonElement>('[data-testid="chat-edit"]')!.click(); });
    type(host.querySelector<HTMLTextAreaElement>('[data-testid="chat-edit-text"]')!, "changed");
    act(() => { host.querySelector<HTMLButtonElement>('[data-testid="chat-edit-send"]')!.click(); });
    await flush();
    expect(held.updateThreadState).toHaveBeenCalledWith("thread_1", request([{ ...human, content: "changed" }], "c1", "__start__"));
  });

  it("two nodes in the parent's next with only one writing messages picks that one", async () => {
    held.run = runView([checkpoint("c1", [human], ["agent"], [], 0), checkpoint("c2", [human, ai], ["a", "b"], ["agent"], 0), checkpoint("c3", [human, ai, human2], ["agent"], ["a", "b"], 0)],
      [step("agent", 0), step("a", 0, { count: 1 }), step("b", 0, { messages: [human2] })]);
    held.updateThreadState.mockResolvedValue(STARTED);
    held.continueRun.mockResolvedValue({});
    mount();
    editSecondQuestion("changed");
    await flush();
    expect(held.updateThreadState.mock.calls[0]![1]).toMatchObject({ asNode: "b", checkpointId: "c3" });
  });

  it("a message without an id offers no Edit", () => {
    const anonymous = { type: "human", content: "and you?" };
    held.run = { ...runView([checkpoint("c1", [human], ["agent"], [], 0), checkpoint("c3", [human, ai, anonymous], ["agent"], [], 1)]), output: { messages: [human, ai, anonymous, ai2] } };
    mount();
    expect(messages().map((item) => item.querySelector('[data-testid="chat-edit"]') !== null)).toEqual([true, false, false, false]);
    expect(host.querySelector('[data-testid="chat-edit-unknown"]')).toBeNull();
  });

  it("says what happens to the later messages when Edit opens", () => {
    mount();
    act(() => { messages()[2]!.querySelector<HTMLButtonElement>('[data-testid="chat-edit"]')!.click(); });
    expect(host.querySelector('[data-testid="chat-edit-note"]')!.textContent).toBe("Editing starts a new run from here; the later messages stay in the earlier run.");
  });

  it("says the agent is busy for a 409 thread_busy", async () => {
    held.updateThreadState.mockRejectedValue(new StudioClientError(409, "thread_busy", "Thread thread_1 has a run executing or waiting to start (run_9)"));
    mount();
    editSecondQuestion("and how are you?");
    await flush();
    const alert = host.querySelector('[data-testid="chat-edit-refusal"]')!;
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toBe("The agent is busy; edit when it finishes.");
    expect(held.continueRun).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("clears a stopped edit refusal when deployment resumes", async () => {
    held.updateThreadState.mockRejectedValue(new StudioClientError(503, "deployment_stopped", "This deployment is stopped"));
    publishDeploymentStop({ mode: "plain", served: true });
    mount();
    editSecondQuestion("and how are you?");
    await flush();
    expect(host.querySelector('[data-testid="chat-edit-refusal"]')?.textContent).toContain("deployment is stopped");
    act(() => publishDeploymentStop({ mode: "running" }));
    expect(host.querySelector('[data-testid="chat-edit-refusal"]')).toBeNull();
  });

  it("says that point is gone for a 422 checkpoint_not_found", async () => {
    held.updateThreadState.mockRejectedValue(new StudioClientError(422, "checkpoint_not_found", "No mapped native root checkpoint exists on this thread"));
    mount();
    editSecondQuestion("and how are you?");
    await flush();
    expect(host.querySelector('[data-testid="chat-edit-refusal"]')!.textContent).toBe("That point is no longer on this thread.");
  });

  it("shows any other refusal in the server's words", async () => {
    held.updateThreadState.mockRejectedValue(new StudioClientError(422, "invalid_request", "state update values must be an object of 1 to 100 keys"));
    mount();
    editSecondQuestion("and how are you?");
    await flush();
    expect(host.querySelector('[data-testid="chat-edit-refusal"]')!.textContent).toBe("state update values must be an object of 1 to 100 keys");
  });

  it("still opens the new run when it was written but Continue was refused", async () => {
    held.updateThreadState.mockResolvedValue(STARTED);
    held.continueRun.mockRejectedValue(new StudioClientError(409, "thread_busy", "busy"));
    mount();
    editSecondQuestion("and how are you?");
    await flush();
    expect(navigate).toHaveBeenCalledWith({ kind: "thread", threadId: "thread_2", runId: "run_2", xray: 0, view: "transcript" });
  });

  it("opens the new run under React StrictMode's double mount", async () => {
    held.updateThreadState.mockResolvedValue(STARTED);
    held.continueRun.mockResolvedValue({});
    const route = { kind: "thread", threadId: "thread_1", runId: "run_1", xray: 0, view: "transcript" } as GraphRoute;
    act(() => { root.render(<StrictMode><BridgeChatScreen entryId="graph" route={route} navigate={navigate} theme="light" onThreadChange={() => undefined} /></StrictMode>); });
    editSecondQuestion("and how are you?");
    await flush();
    expect(navigate).toHaveBeenCalledWith({ kind: "thread", threadId: "thread_2", runId: "run_2", xray: 0, view: "transcript" });
  });

  it("moves focus into the text when Edit opens and back to Edit when Cancel closes it", () => {
    mount();
    act(() => { messages()[2]!.querySelector<HTMLButtonElement>('[data-testid="chat-edit"]')!.click(); });
    expect(document.activeElement).toBe(host.querySelector('[data-testid="chat-edit-text"]'));
    act(() => { host.querySelector<HTMLButtonElement>('[data-testid="chat-edit-cancel"]')!.click(); });
    expect(document.activeElement).toBe(messages()[2]!.querySelector('[data-testid="chat-edit"]'));
  });
});

describe("Edit, more exactly", () => {
  it("is not offered on a message with an image, as an edit sends text only", () => {
    const picture = { type: "human", content: [{ type: "image_url", image_url: { url: "data:," } }, { type: "text", text: "and you?" }], id: "m3" };
    held.run = { ...runView([checkpoint("c1", [human]), checkpoint("c2", [human, ai], []), checkpoint("c3", [human, ai, picture])]), output: { messages: [human, ai, picture, ai2] } };
    mount();
    expect(messages().map((item) => item.querySelector('[data-testid="chat-edit"]') !== null)).toEqual([true, false, false, false]);
  });
  it("is offered on a person's message in the role form, as the transcript shows it", () => {
    const asked = { role: "user", content: "and you?", id: "m3" };
    const plain = [{ role: "user", content: "hi", id: "m1" }, { role: "assistant", content: "hello", id: "m2" }];
    held.run = { ...runView([checkpoint("c1", [plain[0]]), checkpoint("c3", [...plain, asked])]), output: { messages: [...plain, asked] } };
    mount();
    expect(messages().map((item) => item.querySelector('[data-testid="chat-edit"]') !== null)).toEqual([true, false, true]);
  });
  it("opens the new run when its own run shows the thread answering before the fork answers", async () => {
    let settle!: (value: unknown) => void;
    held.updateThreadState.mockReturnValue(new Promise((resolve) => { settle = resolve; }));
    held.continueRun.mockResolvedValue({});
    mount();
    editSecondQuestion("and how are you?");
    held.project = { runs: { run_1: { status: "succeeded", attempt: 1 }, run_2: { status: "running", attempt: 1 } }, threads: { thread_1: { lastRunId: "run_2" } },
      interrupts: {} } as unknown as StudioProjectState;
    mount();
    settle({ run: { id: "run_2", threadId: "thread_1" } }); await flush();
    expect(navigate).toHaveBeenCalledWith({ kind: "thread", threadId: "thread_1", runId: "run_2", xray: 0, view: "transcript" });
  });
  it("hides Send edited while another rerun on the screen is starting", () => {
    held.fork.mockReturnValue(new Promise(() => undefined));
    mount();
    act(() => { messages()[2]!.querySelector<HTMLButtonElement>('[data-testid="chat-edit"]')!.click(); });
    expect(host.querySelector('[data-testid="chat-edit-send"]')!.getAttribute("aria-label")).toBe("Send edited: message 3 of 4, your message, and you?");
    act(() => { host.querySelector<HTMLButtonElement>('[data-testid="chat-rerun"]')!.click(); });
    expect(host.querySelector('[data-testid="chat-edit-send"]')).toBeNull();
  });
});

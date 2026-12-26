// @vitest-environment jsdom
// Images in a LangGraph chat: the Composer offers "Add image" only where the send takes images, a chosen image goes
// with the message, a message's inline image is shown, and the Not yet list no longer names attachments.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioEntrySchemas, StudioProjectState, StudioRunView, StudioEntry } from "@omega/studio-protocol/client";
import type { GraphRoute } from "../router/routes.js";
import { NOT_YET } from "../home/EmptyProject.js";
import { BridgeChatScreen } from "./BridgeChatScreen.js";
import { Composer } from "./Composer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const held = vi.hoisted(() => ({
  project: { runs: {}, threads: {}, interrupts: {} } as StudioProjectState,
  run: undefined as unknown, send: vi.fn()
}));

vi.mock("../app/hooks.js", async (original) => ({
  ...await original<typeof import("../app/hooks.js")>(),
  useLoad: (key: string) => {
    if (key.startsWith("bridge-chat-entry:")) return { state: "ready", value: { id: "graph", kind: "bridge", framework: "langgraph", label: "Graph", runnable: true } as unknown as StudioEntry };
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
  useConnection: () => ({ connection: { call: <T,>(request: (api: unknown) => T): T => request({ sendChatMessage: held.send }) } })
}));
vi.mock("../app/EntryView.js", async (original) => ({
  ...await original<typeof import("../app/EntryView.js")>(),
  EntryView: () => <div data-testid="entry-view-stub" />
}));

const runView = (): StudioRunView => ({
  id: "run_1", workflowId: "bridge", traceId: "t", status: "succeeded", createdAt: "", updatedAt: "", startedAt: "", endedAt: null,
  output: { messages: [
    { type: "human", content: [{ type: "text", text: "Here" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
    { type: "ai", content: "A square." }
  ] } as StudioRunView["output"],
  supersteps: 1, steps: [], checkpoints: [], threadId: "thread_1", entryId: "graph"
} as StudioRunView);

let root: Root;
let host: HTMLElement;
const flush = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); }); };

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  held.project = { runs: { run_1: { status: "succeeded", attempt: 1 } }, threads: { thread_1: { lastRunId: "run_1" } }, interrupts: {} } as unknown as StudioProjectState;
  held.run = runView();
  held.send.mockReset();
  held.send.mockResolvedValue({ id: "run_2" });
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe("images in a chat", () => {
  it("a LangGraph chat sends a chosen image with its message and shows it; the agent chat offers no Add image; Not yet no longer lists attachments", async () => {
    const route = { kind: "thread", threadId: "thread_1", runId: "run_1", xray: 0, view: "transcript" } as GraphRoute;
    act(() => { root.render(<BridgeChatScreen entryId="graph" route={route} navigate={() => undefined} theme="light" onThreadChange={() => undefined} />); });
    const shown = host.querySelectorAll<HTMLImageElement>('img[data-testid="chat-image"]');
    expect(shown).toHaveLength(1);
    expect(shown[0]!.src.startsWith("data:image/png;base64,")).toBe(true);
    const input = host.querySelector<HTMLInputElement>('[data-testid="chat-add-image"]')!;
    expect(input).not.toBeNull();
    const bytes = new Uint8Array(6);
    Object.defineProperty(input, "files", { value: [new File([bytes], "a.png", { type: "image/png" })], configurable: true });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
    await flush();
    const field = host.querySelector<HTMLTextAreaElement>('[data-testid="chat-input"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "What is this?");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="chat-send"]')!.click(); });
    await flush();
    expect(held.send).toHaveBeenCalledWith("thread_1",
      { message: "What is this?", images: [{ mediaType: "image/png", data: btoa(String.fromCharCode(...bytes)) }] }, { background: true });

    // While the run works, its read does not hold what it was asked: the message stands under the turn before it.
    held.project = { ...held.project, runs: { ...held.project.runs, run_2: { status: "running", attempt: 1 } }, threads: { thread_1: { lastRunId: "run_2" } } } as unknown as StudioProjectState;
    held.run = { ...runView(), id: "run_2", status: "running", output: null };
    act(() => { root.render(<BridgeChatScreen entryId="graph" route={{ ...route, runId: "run_2" } as GraphRoute} navigate={() => undefined} theme="light" onThreadChange={() => undefined} />); });
    expect([...host.querySelectorAll('[data-testid="chat-text"]')].map((each) => each.textContent)).toEqual(["Here", "A square.", "What is this?"]);
    expect(host.querySelectorAll('img[data-testid="chat-image"]')).toHaveLength(2);
    expect(host.querySelector('[data-testid="bridge-chat-turn"]')!.textContent).toContain("Working on it…");

    act(() => root.render(<Composer title="Agent" answering={false} sending={false} problem={undefined} onSend={() => Promise.resolve(true)} onStop={() => undefined} />));
    expect(host.querySelector('[data-testid="chat-add-image"]')).toBeNull();
    expect(NOT_YET.some(([what]) => /attachment/i.test(what))).toBe(false);
  });
});

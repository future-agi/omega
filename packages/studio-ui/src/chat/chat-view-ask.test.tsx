// The decision card in Chat is the shown reply's (UX audit chat-1, design review): a thread opened with no run in its URL
// (#/t/<thread>) shows the transcript to the chat view's leaf, the thread's newest reply, while the thread's active run
// is its oldest busy one and may be on another branch. The card must be the leaf's ask, never the active run's: with two
// replies of one thread waiting on a tool, Chat offers the shown one's alone, and its Approve or Reject decides that ask
// only; a shown reply with nothing waiting offers no card at all.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioChatView, StudioInfo, StudioInterrupt } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { useDecide } from "../interrupts/useDecide.js";
import { ChatView } from "./ChatView.js";

// What the page holds: the thread's chat view as read (useChat) and what waits for a person (the project store).
const held = vi.hoisted(() => ({ view: undefined as StudioChatView | undefined, decisions: [] as readonly StudioInterrupt[] }));

vi.mock("./useChat.js", async (original) => ({
  ...(await original<typeof import("./useChat.js")>()),
  useChat: () => ({
    view: held.view, live: undefined, loading: false, problem: undefined, sending: false,
    send: async () => false, edit: async () => false, retry: async () => false, stop: () => undefined
  })
}));
vi.mock("../changes/ProjectProvider.js", async (original) => {
  const actual = await original<typeof import("../changes/ProjectProvider.js")>();
  return { ...actual, useWaiting: () => ({ ...actual.useProject(), decisions: held.decisions }) };
});
// A wide window; the rail and the preset picker, which read the server, are not this test's.
vi.mock("../app/hooks.js", async (original) => ({ ...(await original<typeof import("../app/hooks.js")>()), useMediaQuery: () => false }));
vi.mock("../presets/usePresets.js", async (original) => ({ ...(await original<typeof import("../presets/usePresets.js")>()), usePresets: () => ({ ref: null }) }));
vi.mock("../presets/PresetPicker.js", async (original) => ({ ...(await original<typeof import("../presets/PresetPicker.js")>()), PresetPicker: () => null }));
vi.mock("../threads/ThreadsRail.js", async (original) => ({ ...(await original<typeof import("../threads/ThreadsRail.js")>()), ThreadsRail: () => null }));
// The card decides through useDecide(interrupt), which resolves interrupt.id: the ask it is bound to is the one decided.
vi.mock("../interrupts/useDecide.js", async (original) => {
  const actual = await original<typeof import("../interrupts/useDecide.js")>();
  return { ...actual, useDecide: vi.fn(actual.useDecide) };
});

const connection = new StudioConnection("http://127.0.0.1:4190", undefined);

const ask = (id: string, runId: string, toolName: string): StudioInterrupt => ({
  id, runId, threadId: "thread_1", entryId: "support", workflowId: "support", kind: "tool", nodeId: "agent", label: toolName, key: id,
  checkpointId: "cp", reason: "destructive", input: { orderId: "A-1001" }, answerSchema: null, breakpoint: null,
  tool: { toolName, callId: id, inputSchema: null, tag: "destructive", risk: null }, decisions: ["approve", "reject"], status: "pending",
  createdAt: "2026-10-17T10:00:00.000Z", updatedAt: "2026-10-17T10:00:00.000Z", expiresAt: null, resolution: null
});

// thread_1's chat to `leaf`: the message, then the reply that is `leaf` (one of two attempts), still running.
const viewAt = (leaf: string, activeRunId: string | null): StudioChatView => ({
  protocol: "studio-chat/1", threadId: "thread_1", entryId: "support", leaf, transcriptHash: "sha256:0",
  transcript: [
    { role: "user", turn: "t1", text: "Refund my order" },
    { role: "agent", turn: "t1", runId: leaf, status: "running", text: "", error: null, toolCalls: [] }
  ],
  navigation: [{ choices: [], index: 0 }, { choices: [{ id: "run_A", leaf: "run_A" }, { id: leaf, leaf }], index: 1 }],
  activeRunId
});

const page = (runId: string | undefined, runnable = true) => renderToStaticMarkup(
  <ConnectionProvider connection={connection}>
    <ChatView route={{ kind: "thread", threadId: "thread_1", runId, xray: 0 }} entryId="support" navigate={() => undefined} theme="light"
      onThreadChange={() => undefined} title="Support" runnable={runnable} onGraph={() => undefined} />
  </ConnectionProvider>
);
const decided = () => vi.mocked(useDecide).mock.calls.map(([interrupt]) => interrupt.id);

beforeEach(() => { vi.mocked(useDecide).mockClear(); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("the instruction shown in a responded tool call", () => {
  it.each([
    { runnable: true, capabilities: ["chat", "runs"], response: "reviewer note withheld", heading: "INSTRUCTION SENT — TEXT WITHHELD IN THIS VIEW (content capture off)" },
    { runnable: true, capabilities: ["chat", "runs", "call-try"], response: "Call the customer back.", heading: "Instruction the model received" },
    { runnable: true, capabilities: ["chat", "runs", "call-try"], response: "reviewer note withheld", heading: "Instruction the model received" },
    { runnable: false, capabilities: ["content-lane-off"], response: "reviewer note withheld", heading: "INSTRUCTION SENT — TEXT WITHHELD IN THIS VIEW (content capture off)" },
    { runnable: false, capabilities: [], response: "reviewer note withheld", heading: "Instruction the model received" }
  ])("shows $heading (runnable: $runnable, capabilities: $capabilities, response: $response)", ({ runnable, capabilities, response, heading }) => {
    const info: StudioInfo = {
      protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega dev", version: "test" },
      project: { name: "test", source: "manifest", entries: 1, loadErrors: runnable ? 0 : 1 },
      capabilities: ["entries", "threads", "trace", "receipts", ...capabilities],
      store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" },
      docs: { openapi: null, html: null }, limits: { maxBodyBytes: 200_000, outputTruncationBytes: false }
    };
    vi.spyOn(connection, "info", "get").mockReturnValue(info);
    vi.stubGlobal("window", { localStorage: { getItem: () => "shown" } });
    const view = viewAt("run_B", null);
    held.view = { ...view, transcript: view.transcript.map((message) => message.role === "user" ? message : {
      ...message, status: "succeeded", toolCalls: [{ id: "refund", name: "issue_refund", arguments: null, ok: true, error: null,
        result: { approval: "responded", respondedBy: "reviewer", response } }]
    }) };
    held.decisions = [];
    const html = page(undefined, runnable);
    expect([...html.matchAll(/<h3[^>]*>([^<]+)<\/h3>/g)].map((match) => match[1])).toContain(heading);
    expect(html).toContain(response);
  });
});

describe("the decision card in Chat", () => {
  it("is the shown reply's when the URL names no run: B, the leaf the transcript ends at, not A, the active run on another branch", () => {
    held.view = viewAt("run_B", "run_A");
    held.decisions = [ask("iA", "run_A", "issue_refund"), ask("iB", "run_B", "send_email")];
    const html = page(undefined);
    // The transcript ends at B, the thread's newest reply.
    expect(html).toContain('data-run-id="run_B"');
    expect(html).not.toContain('data-run-id="run_A"');
    // One card beneath it, B's own ask: B's tool, B's interrupt; Approve or Reject there decides B's ask alone.
    expect(html.match(/data-testid="decision"/g)).toHaveLength(1);
    expect(html).toContain('data-interrupt-id="iB"');
    expect(html).toContain("Support wants to run send_email");
    expect(html).not.toContain('data-interrupt-id="iA"');
    expect(html).not.toContain("issue_refund");
    expect(decided()).toEqual(["iB"]);
  });

  it("is none when the shown reply has nothing waiting, though the active run on another branch waits on a tool", () => {
    held.view = viewAt("run_C", "run_A");
    held.decisions = [ask("iA", "run_A", "issue_refund")];
    const html = page(undefined);
    expect(html).toContain('data-run-id="run_C"');
    expect(html).not.toContain('data-testid="decision"');
    expect(html).not.toContain("issue_refund");
    expect(decided()).toEqual([]);
  });

  it("is the URL's run's when it names one (a waiting-list row links to it), whatever the thread's active run", () => {
    held.view = viewAt("run_B", "run_A");
    held.decisions = [ask("iA", "run_A", "issue_refund"), ask("iB", "run_B", "send_email")];
    const html = page("run_B");
    expect(html).toContain('data-interrupt-id="iB"');
    expect(html).not.toContain('data-interrupt-id="iA"');
    expect(decided()).toEqual(["iB"]);
  });

  it("is none while the URL names a run the transcript does not show yet (its read in flight or failed): neither that run's ask nor the shown one's", () => {
    held.view = viewAt("run_A", "run_A");
    held.decisions = [ask("iA", "run_A", "issue_refund"), ask("iB", "run_B", "send_email")];
    const html = page("run_B");
    expect(html).toContain('data-run-id="run_A"');
    expect(html).not.toContain('data-testid="decision"');
    expect(decided()).toEqual([]);
  });

  it("is none with no chat view read yet, whatever waits on the thread", () => {
    held.view = undefined;
    held.decisions = [ask("iB", "run_B", "send_email")];
    for (const runId of [undefined, "run_B"]) {
      expect(page(runId)).not.toContain('data-testid="decision"');
    }
    expect(decided()).toEqual([]);
  });
});


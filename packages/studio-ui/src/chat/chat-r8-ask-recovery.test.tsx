// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { heldText } from "../input/carried-text.js";
import type { StudioAskOutcome, StudioChatToolCall, StudioChatView, StudioThread } from "@omega/studio-protocol/client";
import { ChatView } from "./ChatView.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const held = vi.hoisted(() => ({ view: undefined as StudioChatView | undefined, send: vi.fn(async (_message: string) => true) }));
vi.mock("./useChat.js", async (original) => ({
  ...(await original<typeof import("./useChat.js")>()),
  useChat: () => ({ view: held.view, loading: false, sending: false, send: held.send })
}));
vi.mock("../app/hooks.js", async (original) => ({ ...(await original<typeof import("../app/hooks.js")>()), useMediaQuery: () => false }));
vi.mock("../presets/usePresets.js", async (original) => ({ ...(await original<typeof import("../presets/usePresets.js")>()), usePresets: () => ({ ref: null }) }));
vi.mock("../presets/PresetPicker.js", () => ({ PresetPicker: () => null }));
vi.mock("../presets/ModelPicker.js", () => ({ ModelPicker: () => null }));
vi.mock("../connection/ConnectionProvider.js", () => {
  const view = { connection: { info: { capabilities: ["trace"] }, call: (work: (api: unknown) => Promise<unknown>) => work({
    entries: async () => ({ entries: [] }), getRun: async () => ({ steps: [] })
  }) }, gate: { kind: "ready" }, epoch: 0 };
  return { useConnection: () => view, useOptionalConnection: () => view };
});
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...(await original<typeof import("@omega/studio-protocol/client")>()),
  getRunTraceTree: async () => ({ subagents: [], nodes: calls.map(({ id, name, ask }) => ({ kind: "tool", call: { callId: id, toolName: name, ask } })) })
}));
// Keep the real conversation and turn row; replace the rail's server-backed list with this conversation.
vi.mock("../threads/ThreadsRail.js", async () => {
  const { ThreadRow } = await import("../threads/ThreadRow.js");
  const { railThread } = await import("../threads/shown-thread.js");
  return { ThreadsRail: () => <ul><ThreadRow shown={railThread(thread, new Set())} current currentRunId="r8-turn" showEntry={false}
    openThread={noop} openRun={noop} rename={noop} askDelete={noop} copy={noop} saveMetadata={async () => undefined} /></ul> };
});

const noop = () => undefined;
const QUESTION = "  Which train did Rowan Vale take back from Lisbon on 15 May 2026?\nInclude the  departure time.  ";
const ACTION = "Send as new message";
const thread = {
  id: "r8-thread", name: "Lisbon trip", entryId: "trip-planner", status: "idle", metadata: {},
  runs: [{ id: "r8-turn", status: "succeeded", toolCallWaiting: false }], runCount: 1, lastRunId: "r8-turn", lastRunStatus: "succeeded"
} as unknown as StudioThread;
const ask = (id: string, status: StudioAskOutcome["status"], code: string | null, request: string): StudioChatToolCall => ({
  id, name: "ask_agent", ok: status === "done", error: null, arguments: { agent: "travel-desk", request }, result: { status, code },
  ask: { status, code, open: false, runId: status === "done" ? "r8-desk" : null, agentId: "travel-desk", agentName: "Travel Desk", sent: 2, limit: 2 }
});
const calls = [
  ask("ask-answered", "done", null, "Which hotel?"),
  ask("ask-refused", "refused", "ask_refused_by_target", "What is the allowance?"),
  ask("ask-limited", "not_sent", "ask_run_limit", QUESTION)
];

let host: HTMLDivElement;
let root: Root | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove();
  window.localStorage.removeItem("omega-studio-chat-tool-calls");
  held.send.mockClear();
  // Text left in the box waits for the next opening of the chat; each test starts without any.
  heldText(useOptionalConnection()!.connection).length = 0;
});

async function mount(showTools: boolean): Promise<void> {
  if (showTools) window.localStorage.setItem("omega-studio-chat-tool-calls", "shown");
  held.view = {
    protocol: "studio-chat/1", threadId: "r8-thread", entryId: "trip-planner", leaf: "r8-turn", transcriptHash: "sha256:0",
    transcript: [{ role: "user", turn: "t1", text: "Plan the Lisbon trip" },
      { role: "agent", turn: "t1", status: "succeeded", runId: "r8-turn", text: "I still need the return train.", error: null, toolCalls: calls }],
    navigation: [], activeRunId: null
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<ChatView route={{ kind: "thread", threadId: "r8-thread", runId: "r8-turn", xray: 0 }} entryId="trip-planner"
      navigate={noop} onThreadChange={noop} onGraph={noop} theme="light" title="Trip Planner" runnable />);
  });
}

it.each([false, true])("drafts only the limited ask's exact question without sending (tool calls shown: %s)", async (showTools) => {
  await mount(showTools);
  const actions = [...host.querySelectorAll("button")].filter((button) => button.textContent === ACTION);
  expect(actions).toHaveLength(1);
  const [action] = actions;
  const row = action!.closest("li")!;
  if (showTools) expect(row.textContent).not.toContain("ask-limited"); // the tool row does not show its call id; the ask row does
  else expect(row.textContent).toContain("ask-limited");
  expect(row.textContent).toContain("Not sent · ask limit 2 of 2");
  const input = host.querySelector<HTMLTextAreaElement>('[data-testid="chat-input"]')!;
  const details = row.querySelector("details");
  if (showTools) {
    expect(details?.open).toBe(false);
    expect(action!.closest("details")).toBeNull();
  }
  expect(input.value).toBe("");
  await act(async () => { action!.click(); });
  expect(input.value).toBe(QUESTION);
  expect(document.activeElement).toBe(input);
  if (details !== null) {
    expect(details.open).toBe(false);
    details.open = true;
    await act(async () => { action!.click(); });
    expect(details.open).toBe(true);
    expect(input.value).toBe(QUESTION);
  }
  expect(held.send).not.toHaveBeenCalled();
});

it("renders the completed ask summary once on the turn and marks the chat reply Turn complete", async () => {
  await mount(true);
  const summary = "Turn complete · 1 ask answered; 1 refused by policy; 1 not sent (limit reached)";
  const summaries = [...host.querySelectorAll(".status-word")].filter((element) => element.textContent === summary);
  expect.soft(summaries).toHaveLength(1);
  expect.soft(summaries[0]?.closest('[data-testid="thread-run"]')).not.toBeNull();
  expect.soft(host.querySelector('[data-testid="chat-transcript"] [data-testid="chat-reply-status"]')?.textContent).toBe("Turn complete");
});

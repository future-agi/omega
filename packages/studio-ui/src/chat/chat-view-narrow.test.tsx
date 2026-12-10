// Below 600 px Chat keeps every action (owner order 11-19 "nothing off"): the message box, Edit and Retry, the
// conversations rail and the approve or reject card for a reply that waits. Width never removes an action.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { StudioChatView, StudioInterrupt } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { ChatView } from "./ChatView.js";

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
// A phone-width window: only the phone-width query matches.
vi.mock("../app/hooks.js", async (original) => ({
  ...(await original<typeof import("../app/hooks.js")>()),
  useMediaQuery: (query: string) => query === "(max-width: 599px)"
}));
vi.mock("../presets/usePresets.js", async (original) => ({ ...(await original<typeof import("../presets/usePresets.js")>()), usePresets: () => ({ ref: null }) }));
vi.mock("../presets/PresetPicker.js", async (original) => ({ ...(await original<typeof import("../presets/PresetPicker.js")>()), PresetPicker: () => null }));
vi.mock("../threads/ThreadsRail.js", async (original) => ({
  ...(await original<typeof import("../threads/ThreadsRail.js")>()),
  ThreadsRail: () => <aside data-testid="threads-rail" />
}));

const connection = new StudioConnection("http://127.0.0.1:4190", undefined);

const ask = (id: string, runId: string, toolName: string): StudioInterrupt => ({
  id, runId, threadId: "thread_1", entryId: "support", workflowId: "support", kind: "tool", nodeId: "agent", label: toolName, key: id,
  checkpointId: "cp", reason: "destructive", input: { orderId: "A-1001" }, answerSchema: null, breakpoint: null,
  tool: { toolName, callId: id, inputSchema: null, tag: "destructive", risk: null }, decisions: ["approve", "reject"], status: "pending",
  createdAt: "2026-10-17T10:00:00.000Z", updatedAt: "2026-10-17T10:00:00.000Z", expiresAt: null, resolution: null
});

const settled = (): StudioChatView => ({
  protocol: "studio-chat/1", threadId: "thread_1", entryId: "support", leaf: "run_B", transcriptHash: "sha256:0",
  transcript: [
    { role: "user", turn: "t1", text: "Refund my order" },
    { role: "agent", turn: "t1", runId: "run_B", status: "succeeded", text: "Done", error: null, toolCalls: [] }
  ],
  navigation: [{ choices: [], index: 0 }, { choices: [{ id: "run_B", leaf: "run_B" }], index: 0 }],
  activeRunId: null
});

const waiting = (): StudioChatView => ({
  ...settled(),
  transcript: [
    { role: "user", turn: "t1", text: "Refund my order" },
    { role: "agent", turn: "t1", runId: "run_B", status: "running", text: "", error: null, toolCalls: [] }
  ]
});

const page = () => renderToStaticMarkup(
  <ConnectionProvider connection={connection}>
    <ChatView route={{ kind: "thread", threadId: "thread_1", runId: undefined, xray: 0 }} entryId="support" navigate={() => undefined} theme="light"
      onThreadChange={() => undefined} title="Support" runnable onGraph={() => undefined} />
  </ConnectionProvider>
);

describe("Chat below 600 px", () => {
  it("below 600 px Chat keeps the message box, Edit and Retry, and the conversations rail", () => {
    held.view = settled();
    held.decisions = [];
    const html = page();
    for (const id of ["chat-composer", "chat-send", "chat-edit", "chat-retry", "threads-rail"]) expect(html).toContain(`data-testid="${id}"`);
    expect(html).not.toContain('data-testid="narrow-notice"');
    expect(html).not.toContain("Studio is best on a larger screen");
  });

  it("below 600 px Chat shows the answer card of the reply that waits", () => {
    held.view = waiting();
    held.decisions = [ask("iB", "run_B", "send_email")];
    const html = page();
    expect(html.match(/data-testid="decision"/g)).toHaveLength(1);
    expect(html).toContain('data-interrupt-id="iB"');
    expect(html).toContain("Support wants to run send_email");
  });
});

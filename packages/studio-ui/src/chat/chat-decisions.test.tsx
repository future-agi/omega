// @vitest-environment jsdom
// Chat says each decision in one line with its reason: who approved or rejected what, and why. The card goes away once it is
// decided, here or in another window, and the reply after it does not say so. A tab opened later reads the chat's list once.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioChatView, StudioInterrupt } from "@omega/studio-protocol/client";
import type { GraphRoute } from "../router/routes.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const held = vi.hoisted(() => ({
  view: undefined as StudioChatView | undefined,
  known: {} as Record<string, unknown>,
  interrupts: vi.fn(async (_filter: unknown): Promise<unknown> => ({ interrupts: [] })),
}));

vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...(await original<typeof import("@omega/studio-protocol/client")>()),
  listInterrupts: (_api: unknown, filter: unknown) => held.interrupts(filter),
}));
vi.mock("./useChat.js", async (original) => ({
  ...(await original<typeof import("./useChat.js")>()),
  useChat: () => ({
    view: held.view,
    live: undefined,
    loading: false,
    problem: undefined,
    sending: false,
    send: async () => true,
    edit: async () => false,
    retry: async () => false,
    stop: () => undefined,
  }),
}));
vi.mock("../changes/ProjectProvider.js", async (original) => {
  const actual = await original<typeof import("../changes/ProjectProvider.js")>();
  return {
    ...actual,
    useWaiting: () => ({ ...actual.useProject(), decisions: [], known: held.known }),
  };
});
vi.mock("../app/hooks.js", async (original) => ({
  ...(await original<typeof import("../app/hooks.js")>()),
  useMediaQuery: () => false,
}));
vi.mock("../presets/usePresets.js", async (original) => ({
  ...(await original<typeof import("../presets/usePresets.js")>()),
  usePresets: () => ({ ref: null }),
}));
vi.mock("../presets/PresetPicker.js", async (original) => ({
  ...(await original<typeof import("../presets/PresetPicker.js")>()),
  PresetPicker: () => null,
}));
vi.mock("../presets/ModelPicker.js", async (original) => ({
  ...(await original<typeof import("../presets/ModelPicker.js")>()),
  ModelPicker: () => null,
}));
vi.mock("../threads/ThreadsRail.js", async (original) => ({
  ...(await original<typeof import("../threads/ThreadsRail.js")>()),
  ThreadsRail: () => null,
}));

const { ConnectionProvider } = await import("../connection/ConnectionProvider.js");
const { StudioConnection } = await import("../connection/connection.js");
const { ChatView } = await import("./ChatView.js");
const connection = new StudioConnection("http://127.0.0.1:4190", undefined);

const decided = (
  runId: string,
  callId: string,
  resolution: Partial<NonNullable<StudioInterrupt["resolution"]>>,
  more: Partial<StudioInterrupt> = {},
): StudioInterrupt =>
  ({
    id: `${runId}:tool:${callId}`,
    runId,
    threadId: "thread_1",
    entryId: "desk",
    workflowId: "desk",
    kind: "tool",
    nodeId: "desk",
    label: "refund",
    key: callId,
    checkpointId: "cp",
    reason: "Refunds move money.",
    input: { amount: 300 },
    answerSchema: null,
    breakpoint: null,
    tool: { toolName: "refund", callId, tag: null, risk: null, inputSchema: null },
    decisions: ["approve", "reject"],
    status: "resolved",
    createdAt: "2026-11-27T22:13:00.000Z",
    updatedAt: "2026-11-27T22:13:30.000Z",
    expiresAt: null,
    resolution: {
      decision: "approve",
      reason: null,
      answer: null,
      actor: "local",
      resolvedAt: "2026-11-27T22:13:30.000Z",
      receiptId: "rc",
      ...resolution,
    },
    ...more,
  }) as unknown as StudioInterrupt;
const reply = (runId: string, ...calls: string[]) => [
  { role: "user", turn: runId, text: "Refund it" },
  {
    role: "agent",
    turn: runId,
    runId,
    status: "succeeded",
    text: "Done.",
    error: null,
    toolCalls: calls.map((id) => ({
      id,
      name: "refund",
      arguments: { amount: 300 },
      ok: true,
      error: null,
      result: {},
    })),
  },
];
const chatOf = (...transcript: unknown[]): StudioChatView =>
  ({
    protocol: "studio-chat/1",
    threadId: "thread_1",
    entryId: "desk",
    leaf: "run_2",
    transcriptHash: "sha256:0",
    transcript,
    navigation: transcript.map(() => ({ choices: [], index: 0 })),
    activeRunId: null,
  }) as unknown as StudioChatView;

let root: Root | undefined;
let host: HTMLElement;
afterEach(async () => {
  await act(async () => root?.unmount());
  host.remove();
  held.known = {};
  held.interrupts.mockReset().mockResolvedValue({ interrupts: [] });
});
const draw = () =>
  act(async () => {
    root!.render(
      <ConnectionProvider connection={connection}>
        <ChatView
          route={{ kind: "thread", threadId: "thread_1", runId: "run_2", xray: 0 } as GraphRoute}
          entryId="desk"
          navigate={() => undefined}
          theme="light"
          onThreadChange={() => undefined}
          title="Desk"
          runnable
          onGraph={() => undefined}
        />
      </ConnectionProvider>,
    );
  });
async function mount(): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await draw();
}
const lines = (runId: string) =>
  [
    ...host.querySelectorAll<HTMLElement>(
      `[data-run-id="${runId}"] [data-testid="chat-decision-line"]`,
    ),
  ].map((line) => (line.textContent ?? "").replace(/ · \d{1,2}:\d{2}\s?(AM|PM)?/i, ""));

describe("the decisions of a chat", () => {
  it("are one line each in their own reply, with who, what and why, in the order they were made", async () => {
    held.view = chatOf(...reply("run_1", "a"), ...reply("run_2", "b", "c", "d"));
    held.interrupts.mockResolvedValue({
      interrupts: [
        decided("run_2", "c", {
          decision: "reject",
          reason: "Not without the receipt.",
          actor: "user:maya",
          resolvedAt: "2026-11-27T22:16:00.000Z",
        }),
        decided("run_2", "b", {
          reason: "The parcel was late.",
          resolvedAt: "2026-11-27T22:15:00.000Z",
        }),
        decided("run_2", "d", { edits: { amount: 100 }, resolvedAt: "2026-11-27T22:17:00.000Z" }),
        decided("run_1", "a", {}),
        decided("run_2", "p", {}, { kind: "breakpoint" }),
        decided("run_2", "w", {}, {
          status: "pending",
          resolution: null,
        } as Partial<StudioInterrupt>),
      ],
    });
    await mount();
    expect(held.interrupts.mock.calls).toEqual([[{ threadId: "thread_1", status: "all" }]]);
    expect(lines("run_1")).toEqual(["Approved by you · refund"]);
    expect(lines("run_2")).toEqual([
      "Approved by you · refund“The parcel was late.”",
      "Rejected by maya · refund“Not without the receipt.”",
      "Approved with edits by you · refund",
    ]);
  });

  it("say one that was just made, here or in another window, without another read", async () => {
    held.view = chatOf(...reply("run_2", "b"));
    await mount();
    expect(lines("run_2")).toEqual([]);
    const made = decided("run_2", "b", { decision: "reject", reason: "Too much." });
    held.known = { [made.id]: made };
    await draw();
    expect(lines("run_2")).toEqual(["Rejected by you · refund“Too much.”"]);
    expect(held.interrupts).toHaveBeenCalledTimes(1);
  });

  it("are not asked for in a chat that called no tool, and a failed read leaves the chat as it is", async () => {
    held.view = chatOf(...reply("run_2"));
    await mount();
    expect(held.interrupts).not.toHaveBeenCalled();
    held.interrupts.mockRejectedValue(new Error("offline"));
    held.view = chatOf(...reply("run_2", "b"));
    await draw();
    expect(host.querySelector('[data-testid="chat-text"]')).not.toBeNull();
    expect(lines("run_2")).toEqual([]);
  });
});

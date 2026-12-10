// @vitest-environment jsdom
// Chat and the conversation's subagents (round 7): ⋯ > Subagents and Alt+S open the conversation's Subagents panel (its
// turns latest first), the panel stays open across a send, Esc from the message box closes it and leaves focus in the
// box, and below 600 px the conversations rail closes once a conversation is chosen.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioChatView, StudioInterrupt } from "@omega/studio-protocol/client";
import type { GraphRoute } from "../router/routes.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const held = vi.hoisted(() => ({
  view: undefined as StudioChatView | undefined, decisions: [] as readonly StudioInterrupt[], phone: false,
  rail: [] as Array<Record<string, unknown>>, panel: [] as Array<Record<string, unknown>>
}));

vi.mock("./useChat.js", async (original) => ({
  ...(await original<typeof import("./useChat.js")>()),
  useChat: () => ({
    view: held.view, live: undefined, loading: false, problem: undefined, sending: false,
    send: async () => true, edit: async () => false, retry: async () => false, stop: () => undefined
  })
}));
vi.mock("../changes/ProjectProvider.js", async (original) => {
  const actual = await original<typeof import("../changes/ProjectProvider.js")>();
  return { ...actual, useWaiting: () => ({ ...actual.useProject(), decisions: held.decisions, known: {} }) };
});
vi.mock("../app/hooks.js", async (original) => ({
  ...(await original<typeof import("../app/hooks.js")>()),
  useMediaQuery: (query: string) => held.phone && query === "(max-width: 599px)"
}));
vi.mock("../presets/usePresets.js", async (original) => ({ ...(await original<typeof import("../presets/usePresets.js")>()), usePresets: () => ({ ref: null }) }));
vi.mock("../presets/PresetPicker.js", async (original) => ({ ...(await original<typeof import("../presets/PresetPicker.js")>()), PresetPicker: () => null }));
vi.mock("../presets/ModelPicker.js", async (original) => ({ ...(await original<typeof import("../presets/ModelPicker.js")>()), ModelPicker: () => null }));
vi.mock("../threads/ThreadsRail.js", async (original) => ({
  ...(await original<typeof import("../threads/ThreadsRail.js")>()),
  ThreadsRail: (props: Record<string, unknown>) => { held.rail.push(props); return <aside data-testid="threads-rail" />; }
}));
vi.mock("../subagents/subagents-menu.js", async (original) => ({
  ...(await original<typeof import("../subagents/subagents-menu.js")>()),
  ConversationSubagentsDrawer: (props: Record<string, unknown>) => { held.panel.push(props); return <aside data-testid="conversation-subagents" />; }
}));

const { ConnectionProvider } = await import("../connection/ConnectionProvider.js");
const { StudioConnection } = await import("../connection/connection.js");
const { ChatView } = await import("./ChatView.js");
const { conversationSubagentTurns } = await import("../subagents/conversation-turns.js");
const panelTurns = () => conversationSubagentTurns(held.panel.at(-1)!.messages as Parameters<typeof conversationSubagentTurns>[0]).map((turn) => turn.runId);
const connection = new StudioConnection("http://127.0.0.1:4190", undefined);

const twoTurns = (): StudioChatView => ({
  protocol: "studio-chat/1", threadId: "thread_1", entryId: "lead", leaf: "run_2", transcriptHash: "sha256:0",
  transcript: [
    { role: "user", turn: "t1", text: "Review the pull request" },
    { role: "agent", turn: "t1", runId: "run_1", status: "succeeded", text: "Started a reviewer", error: null, toolCalls: [] },
    { role: "user", turn: "t2", text: "Thanks" },
    { role: "agent", turn: "t2", runId: "run_2", status: "succeeded", text: "You're welcome", error: null, toolCalls: [] }
  ],
  navigation: [{ choices: [], index: 0 }, { choices: [{ id: "run_1", leaf: "run_2" }], index: 0 }],
  activeRunId: null
} as unknown as StudioChatView);

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
  held.view = undefined; held.decisions = []; held.phone = false; held.rail = []; held.panel = [];
});

const page = (route: GraphRoute) => (
  <ConnectionProvider connection={connection}>
    <ChatView route={route} entryId="lead" navigate={() => undefined} theme="light" onThreadChange={() => undefined} title="Lead" runnable onGraph={() => undefined} />
  </ConnectionProvider>
);
const at = (runId: string | undefined): GraphRoute => ({ kind: "thread", threadId: "thread_1", runId, xray: 0 }) as GraphRoute;

async function mount(route: GraphRoute): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(page(route)); });
  return host;
}
const workspace = () => host!.querySelector('[data-testid="chat-view"]')!;

async function openFromMenu(): Promise<void> {
  await act(async () => { (host!.querySelector('[data-testid="chat-menu"]') as HTMLButtonElement).click(); });
  await act(async () => { (host!.querySelector('[data-testid="chat-subagents"]') as HTMLButtonElement).click(); });
}

describe("Chat's conversation Subagents panel", () => {
  it("⋯ > Subagents opens the conversation's panel with its turns, latest first", async () => {
    held.view = twoTurns();
    await mount(at("run_2"));
    await openFromMenu();
    expect(workspace().getAttribute("data-drawer")).toBe("conversation-subagents");
    expect(host!.querySelector('[data-testid="conversation-subagents"]')).not.toBeNull();
    expect(panelTurns()).toEqual(["run_2", "run_1"]);
  });

  it("Alt+S opens the conversation's panel, from the message box too", async () => {
    held.view = twoTurns();
    await mount(at("run_2"));
    const box = host!.querySelector('[data-testid="chat-input"]') as HTMLTextAreaElement;
    box.focus();
    await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "ß", code: "KeyS", altKey: true, bubbles: true, cancelable: true })); });
    expect(workspace().getAttribute("data-drawer")).toBe("conversation-subagents");
  });

  it("the panel stays open across a send", async () => {
    held.view = twoTurns();
    await mount(at("run_2"));
    await openFromMenu();
    held.view = { ...twoTurns(), leaf: "run_3", transcript: [...twoTurns().transcript,
      { role: "user", turn: "t3", text: "One more" }, { role: "agent", turn: "t3", runId: "run_3", status: "running", text: "", error: null, toolCalls: [] }] } as StudioChatView;
    await act(async () => { root!.render(page(at("run_3"))); });
    expect(workspace().getAttribute("data-drawer")).toBe("conversation-subagents");
    expect(panelTurns()).toEqual(["run_3", "run_2", "run_1"]);
  });

  it("Esc from the message box closes the panel and leaves focus in the box", async () => {
    held.view = twoTurns();
    await mount(at("run_2"));
    await openFromMenu();
    const box = host!.querySelector('[data-testid="chat-input"]') as HTMLTextAreaElement;
    box.focus();
    await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(workspace().getAttribute("data-drawer")).toBe("");
    expect(document.activeElement).toBe(box);
  });
});

describe("Chat's conversations rail below 600 px", () => {
  it("closes once a conversation is chosen below 600 px, and not on a wide window", async () => {
    held.phone = true;
    held.view = twoTurns();
    await mount(at("run_2"));
    expect(held.rail.at(-1)!.narrow).toBe(true);
    await act(async () => { root!.unmount(); });
    host!.remove(); root = undefined; host = undefined;
    held.phone = false; held.rail = [];
    await mount(at("run_2"));
    expect(held.rail.at(-1)!.narrow).not.toBe(true);
  });
});

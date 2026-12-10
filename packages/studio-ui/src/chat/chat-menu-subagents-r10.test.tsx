// @vitest-environment jsdom
// Round 10: the conversation header's ⋯ menu names the running count on its Subagents item, "Subagents · 1 running", and
// reads plain "Subagents" while none runs.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioChatView, StudioSubagent } from "@omega/studio-protocol/client";
import type { GraphRoute } from "../router/routes.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const held = vi.hoisted(() => ({ view: undefined as StudioChatView | undefined, subagents: [] as unknown[] }));
const connection = vi.hoisted(() => ({
  get info() { return { capabilities: ["runs", "trace"] }; }, call: (work: (api: unknown) => Promise<unknown>) => work({})
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...(await original<typeof import("../connection/ConnectionProvider.js")>()),
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } })
}));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...(await original<typeof import("@omega/studio-protocol/client")>()),
  getRunTraceTree: vi.fn(async (_api: unknown, runId: string) => ({ runId, status: "running", live: true, endedAt: null, subagents: held.subagents, nodes: [] }))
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
  return { ...actual, useWaiting: () => ({ ...actual.useProject(), decisions: [], known: {} }) };
});
vi.mock("../app/hooks.js", async (original) => ({
  ...(await original<typeof import("../app/hooks.js")>()), useMediaQuery: () => false
}));
vi.mock("../presets/usePresets.js", async (original) => ({ ...(await original<typeof import("../presets/usePresets.js")>()), usePresets: () => ({ ref: null }) }));
vi.mock("../presets/PresetPicker.js", async (original) => ({ ...(await original<typeof import("../presets/PresetPicker.js")>()), PresetPicker: () => null }));
vi.mock("../presets/ModelPicker.js", async (original) => ({ ...(await original<typeof import("../presets/ModelPicker.js")>()), ModelPicker: () => null }));
vi.mock("../threads/ThreadsRail.js", async (original) => ({ ...(await original<typeof import("../threads/ThreadsRail.js")>()), ThreadsRail: () => null }));

const { ChatView } = await import("./ChatView.js");

function child(id: string, status: StudioSubagent["status"]): StudioSubagent {
  return { id, sessionId: id, parentSessionId: null, task: null, profileName: null, runtime: "shell", status, startedAt: new Date().toISOString(), endedAt: null,
    durationMs: null, exitCode: null, code: null, message: null, childRunId: null, outputPreview: null, outputRecorded: false, startedByTool: true, children: [] } as StudioSubagent;
}
const oneTurn = (): StudioChatView => ({
  protocol: "studio-chat/1", threadId: "thread_1", entryId: "lead", leaf: "run_1", transcriptHash: "sha256:0",
  transcript: [
    { role: "user", turn: "t1", text: "Review the pull request" },
    { role: "agent", turn: "t1", runId: "run_1", status: "running", text: "Started a reviewer", error: null, toolCalls: [] }
  ],
  navigation: [{ choices: [], index: 0 }], activeRunId: "run_1"
} as unknown as StudioChatView);

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
  held.view = undefined; held.subagents = [];
});

async function menuItem(): Promise<HTMLElement | null> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const route = { kind: "thread", threadId: "thread_1", runId: "run_1", xray: 0 } as GraphRoute;
  await act(async () => {
    root!.render(<ChatView route={route} entryId="lead" navigate={() => undefined} theme="light" onThreadChange={() => undefined} title="Lead" runnable onGraph={() => undefined} />);
  });
  for (let tick = 0; tick < 8; tick += 1) await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
  await act(async () => { host!.querySelector<HTMLButtonElement>('[data-testid="chat-menu"]')!.click(); });
  return host.querySelector<HTMLElement>('[data-testid="chat-subagents"]');
}
const words = (item: HTMLElement) => (item.textContent ?? "").replace(/\s*Alt\+S\s*$/, "").trim();

describe("the conversation header's ⋯ menu", () => {
  it("reads 'Subagents · 1 running' while one subagent runs", async () => {
    held.view = oneTurn();
    held.subagents = [child("s1", "running")];
    const item = await menuItem();
    expect(item).not.toBeNull();
    expect(words(item!)).toBe("Subagents · 1 running");
  });

  it("reads plain 'Subagents' while none runs", async () => {
    held.view = oneTurn();
    held.subagents = [child("s1", "finished")];
    const item = await menuItem();
    expect(item).not.toBeNull();
    expect(words(item!)).toBe("Subagents");
  });

  it("counts a child that starts during the turn and runs after it ends, from the turn's own status change", async () => {
    held.view = oneTurn();
    held.subagents = [];
    const first = await menuItem();
    expect(words(first!)).toBe("Subagents");
    // The child starts while the turn runs; the turn ends and the child still runs.
    held.subagents = [child("s1", "interrupted")];
    const ended = oneTurn();
    held.view = { ...ended, transcript: ended.transcript.map((item) => item.role === "agent" ? { ...item, status: "succeeded" } : item), activeRunId: null } as unknown as StudioChatView;
    const route = { kind: "thread", threadId: "thread_1", runId: "run_1", xray: 0 } as GraphRoute;
    await act(async () => {
      root!.render(<ChatView route={route} entryId="lead" navigate={() => undefined} theme="light" onThreadChange={() => undefined} title="Lead" runnable onGraph={() => undefined} />);
    });
    for (let tick = 0; tick < 8; tick += 1) await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
    const item = host!.querySelector<HTMLElement>('[data-testid="chat-subagents"]');
    expect(item).not.toBeNull();
    expect(words(item!)).toBe("Subagents · 1 running");
  });
});

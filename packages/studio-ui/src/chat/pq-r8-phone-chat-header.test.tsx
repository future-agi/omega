// @vitest-environment jsdom
// Chat's header on a phone (below 600 px) fits in two rows: the agent, ⋯ and Chat | Graph, then the Run settings summary.
// What the reply on screen ran with, where it was recorded and the reasoning effort are not in the fixed header there: Ran with
// and the effort sit in the Run settings sheet the summary opens, and ⋯ offers no "more" row while it would be empty. A wider
// window's bar holds no Ran with: which assistant a reply ran with is said on its own meta line (Transcript). On a
// phone the conversations drawer closes once a conversation is picked or New conversation makes one. Deterministic component
// interactions in jsdom, local dependencies mocked; not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioChatView } from "@omega/studio-protocol/client";
import { EMPTY_PROJECT_STORE } from "../changes/project-store.js";

const held = vi.hoisted(() => ({ narrow: false, view: undefined as unknown, created: 0 }));
const connection = vi.hoisted(() => {
  const thread = (id: string) => ({
    id, name: id, entryId: "lead", metadata: {}, status: "idle", runs: [], runCount: 0, lastRunId: null, lastRunStatus: null,
    createdAt: "2020-01-01T00:00:00Z", updatedAt: "2020-01-01T00:00:00Z"
  });
  const api = {
    getRun: async () => ({ steps: [] }),
    send: async () => ({ calls: [] }),
    listThreads: async () => ({ threads: [thread("thread_1")], total: 1, nextOffset: null }),
    countThreads: async () => ({ count: 1 }),
    createThread: async () => { held.created += 1; return thread(`thread_new_${held.created}`); }
  };
  return {
    api,
    get info() {
      return {
        protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega dev", version: "test" },
        project: { name: "phone", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs", "trace"],
        store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" },
        docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576 }
      };
    },
    subscribeIdentity: () => () => undefined,
    call: (work: (client: unknown) => Promise<unknown>) => work(api)
  };
});
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready", info: connection.info } }),
  useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready", info: connection.info } })
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("../chat/useChat.js", async (original) => ({
  ...(await original<typeof import("../chat/useChat.js")>()),
  useChat: () => ({
    view: held.view, live: undefined, loading: false, problem: undefined, sending: false,
    send: async () => false, edit: async () => false, retry: async () => false, stop: () => undefined
  })
}));
vi.mock("../app/hooks.js", async (original) => ({
  ...(await original<typeof import("../app/hooks.js")>()),
  useMediaQuery: (query: string) => held.narrow && (query === "(max-width: 599px)" || query === "(max-width: 1099px)")
}));
vi.mock("../changes/ProjectProvider.js", async (original) => ({
  ...(await original<typeof import("../changes/ProjectProvider.js")>()), useProject: () => ({ ...EMPTY_PROJECT_STORE, ready: true, setLeaving: vi.fn() })
}));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 0 }) }));
vi.mock("../run/shown-run.js", async (original) => ({ ...(await original<typeof import("../run/shown-run.js")>()), useToolWaitingRuns: () => new Set<string>() }));
vi.mock("../presets/usePresets.js", async (original) => ({ ...(await original<typeof import("../presets/usePresets.js")>()), usePresets: () => ({ ref: null }) }));
vi.mock("../presets/PresetPicker.js", async (original) => ({
  ...(await original<typeof import("../presets/PresetPicker.js")>()), PresetPicker: () => <div data-testid="preset-picker-wrap" />
}));
vi.mock("../presets/ModelPicker.js", async (original) => ({
  ...(await original<typeof import("../presets/ModelPicker.js")>()), ModelPicker: () => <div data-testid="model-picker-wrap" />
}));
vi.mock("../threads/ThreadsRail.js", async (original) => ({ ...(await original<typeof import("../threads/ThreadsRail.js")>()), ThreadsRail: () => null }));

const { ChatView } = await import("./ChatView.js");
const { ThreadsRail } = await vi.importActual<typeof import("../threads/ThreadsRail.js")>("../threads/ThreadsRail.js");

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
  held.narrow = false; held.view = undefined; held.created = 0;
  window.localStorage.clear();
});

async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
}

async function mount(element: React.ReactElement): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(element); });
  await settle();
  return host;
}

const view = (): StudioChatView => ({
  protocol: "studio-chat/1", threadId: "thread_1", entryId: "lead", leaf: "run_1", transcriptHash: "sha256:0",
  transcript: [
    { role: "user", turn: "t1", text: "Where is my refund?" },
    { role: "agent", turn: "t1", runId: "run_1", status: "succeeded", text: "On its way", error: null, toolCalls: [] }
  ],
  navigation: [{ choices: [], index: 0 }, { choices: [{ id: "run_1", leaf: "run_1" }], index: 0 }],
  activeRunId: null
} as unknown as StudioChatView);

const chat = () => (
  <ChatView route={{ kind: "thread", threadId: "thread_1", runId: "run_1", xray: 0 }} entryId="lead" navigate={() => undefined} theme="light"
    onThreadChange={() => undefined} title="Lead" runnable onGraph={() => undefined} />
);

/** What the bar draws in place, outside the Run settings sheet (which lies over the bottom of the screen on a phone). */
const inHeader = (page: HTMLElement, selector: string) =>
  [...page.querySelectorAll<HTMLElement>(`[data-testid="chat-bar"] ${selector}`)].filter((item) => item.closest(".run-settings-controls") === null);

describe("Chat's header on a phone", () => {
  it("keeps Ran with, Recorded in and the effort out of the fixed bar; the Run settings sheet holds Ran with, and ⋯ adds no row", async () => {
    held.narrow = true;
    held.view = view();
    const page = await mount(chat());
    expect(page.querySelector('[data-testid="ran-with"]')).not.toBeNull();
    expect(inHeader(page, '[data-testid="ran-with"]').length).toBe(0);
    expect(inHeader(page, ".run-project, .chat-bar-more").length).toBe(0);
    expect(inHeader(page, "#chat-effort-lead").length).toBe(0);
    const sheet = page.querySelector('[data-testid="run-settings-bar"] .run-settings-controls');
    expect(sheet?.querySelector('[data-testid="run-settings-more"] [data-testid="ran-with"]')).not.toBeNull();
    await act(async () => { page.querySelector<HTMLButtonElement>('[data-testid="chat-menu"]')!.click(); });
    expect(page.querySelector('[data-testid="chat-run-settings"]')).toBeNull();
  });

  it("wider, the bar has no Ran with and the Run settings hold no more choices", async () => {
    held.view = view();
    const page = await mount(chat());
    expect(page.querySelector('[data-testid="chat-bar"] [data-testid="ran-with"]')).toBeNull();
    expect(page.querySelector('[data-testid="run-settings-more"]')).toBeNull();
  });
});

describe("the conversations drawer on a phone", () => {
  const rail = (navigate: () => void) => (
    <ThreadsRail entryId="lead" currentThreadId="thread_1" currentRunId={undefined} refresh="" stateless={false}
      navigate={navigate} onChange={() => undefined} openWhenWide narrow />
  );
  const open = async (page: HTMLElement) => {
    await act(async () => { page.querySelector<HTMLButtonElement>('[data-testid="rail-toggle"]')!.click(); });
    await settle();
    expect(page.querySelector('[data-testid="threads-rail"]')?.getAttribute("data-open")).toBe("true");
  };

  it("New conversation makes one, opens it and closes the drawer", async () => {
    const navigate = vi.fn();
    const page = await mount(rail(navigate));
    await open(page);
    await act(async () => { page.querySelector<HTMLButtonElement>('[data-testid="thread-new"]')!.click(); });
    await settle();
    expect(held.created).toBe(1);
    expect(navigate).toHaveBeenCalledWith({ kind: "thread", threadId: "thread_new_1", runId: undefined, xray: 0 });
    expect(page.querySelector('[data-testid="threads-rail"]')?.getAttribute("data-open")).toBe("false");
  });
});

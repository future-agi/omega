// @vitest-environment jsdom
// On a phone Chat's ⋯ offers "Show more choices" only while the model has a reasoning effort, and its row holds that effort.
// Where the reply on screen was recorded ("Recorded in <project>"), which a model without a reasoning effort has too, is
// said once, under the transcript, so with a model that takes no effort ⋯ offers no item that opens an empty row.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useEffect, useState, type ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioChatView } from "@omega/studio-protocol/client";

const held = vi.hoisted(() => ({ project: undefined as string | undefined, view: undefined as unknown }));
const connection = vi.hoisted(() => ({
  get info() { return { capabilities: ["runs", "trace"] }; }, call: async () => { throw new Error("not read here"); }
}));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready", info: connection.info } }), useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready", info: connection.info } })
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("./useChat.js", async (original) => ({
  ...(await original<typeof import("./useChat.js")>()),
  useChat: () => ({
    view: held.view, live: undefined, loading: false, problem: undefined, sending: false,
    send: async () => false, edit: async () => false, retry: async () => false, stop: () => undefined
  })
}));
vi.mock("../app/hooks.js", async (original) => ({
  ...(await original<typeof import("../app/hooks.js")>()),
  useMediaQuery: (query: string) => query === "(max-width: 599px)"
}));
vi.mock("../presets/usePresets.js", async (original) => ({ ...(await original<typeof import("../presets/usePresets.js")>()), usePresets: () => ({ ref: null }) }));
vi.mock("../presets/useModelChoice.js", async (original) => ({
  ...(await original<typeof import("../presets/useModelChoice.js")>()),
  // A model that takes no reasoning effort.
  useModelChoice: () => ({ chosen: "anthropic:claude", models: [], choose: () => undefined })
}));
vi.mock("../presets/RunSettingsBar.js", () => ({ RunSettingsBar: () => <div data-testid="run-settings-summary" /> }));
vi.mock("../threads/ThreadsRail.js", async (original) => ({ ...(await original<typeof import("../threads/ThreadsRail.js")>()), ThreadsRail: () => null }));
// The run's project, as the real link shows it: nothing at first, then the project once it is read (or nothing, without one).
vi.mock("../projects/ProjectScreens.js", () => ({
  LazyRunProjectLink: ({ runId, label }: { readonly runId: string; readonly label?: string }): ReactElement | null => {
    const [name, setName] = useState<string | undefined>();
    useEffect(() => { void Promise.resolve().then(() => setName(held.project)); }, [runId]);
    return name === undefined ? null : <p className="quiet run-project" data-testid="run-project">{label} <a href="#/projects/p_1" data-testid="run-project-link">{name}</a></p>;
  }
}));

const { ChatView } = await import("./ChatView.js");

const view = (): StudioChatView => ({
  protocol: "studio-chat/1", threadId: "thread_1", entryId: "support", leaf: "run_1", transcriptHash: "sha256:0",
  transcript: [
    { role: "user", turn: "t1", text: "Hello" },
    { role: "agent", turn: "t1", runId: "run_1", status: "succeeded", text: "Hi", error: null, toolCalls: [] }
  ],
  navigation: [{ choices: [], index: 0 }, { choices: [{ id: "run_1", leaf: "run_1" }], index: 0 }],
  activeRunId: null
} as unknown as StudioChatView);

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
  held.project = undefined; held.view = undefined;
});

async function mount(): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<ChatView route={{ kind: "thread", threadId: "thread_1", runId: "run_1", xray: 0 }} entryId="support" navigate={() => undefined} theme="light"
      onThreadChange={() => undefined} title="Support" runnable onGraph={() => undefined} />);
  });
  for (let index = 0; index < 5; index += 1) await act(async () => { await Promise.resolve(); });
  return host;
}

async function openMenu(page: HTMLElement): Promise<void> {
  await act(async () => { page.querySelector<HTMLButtonElement>('[data-testid="chat-menu"]')!.click(); });
}

describe("Chat's ⋯ on a phone, with a model that takes no reasoning effort", () => {
  it("says once, under the transcript and outside the bar, where the reply on screen was recorded, and ⋯ adds no row", async () => {
    held.view = view();
    held.project = "Acme";
    const page = await mount();
    const recorded = page.querySelectorAll('[data-testid="run-project"]');
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.closest(".chat-note.chat-recorded")).not.toBeNull();
    expect(recorded[0]!.textContent).toBe("Recorded in Acme");
    expect(recorded[0]!.closest('[data-testid="chat-bar"]')).toBeNull();
    expect(page.querySelector('[data-testid="chat-reasoning-effort"]')).toBeNull();
    expect(page.querySelector('[data-testid="chat-run-settings-row"]')).toBeNull();
    await openMenu(page);
    expect(page.querySelector('[data-testid="chat-run-settings"]')).toBeNull();
    expect(page.querySelector('[data-testid="chat-run-settings-row"]')).toBeNull();
  });

  it("does not offer it when the row would be empty: no project and no reasoning effort", async () => {
    held.view = view();
    const page = await mount();
    await openMenu(page);
    expect(page.querySelector('[data-testid="chat-menu-list"], [role="menu"]')).not.toBeNull();
    expect(page.querySelector('[data-testid="chat-run-settings"]')).toBeNull();
    expect(page.querySelector('[data-testid="chat-run-settings-row"]')).toBeNull();
  });
});

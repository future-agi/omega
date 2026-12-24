// @vitest-environment jsdom
// On a phone, a conversation picked from the conversations list (which lies over the chat) closes the list and keyboard
// focus goes into the conversation opened: its transcript. Opening another conversation shows "Opening the conversation…"
// first (router/useScreen.ts), so the chat is mounted again; focus must not be left on the page's body.
import { act, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { StudioPageRoute } from "../router/routes.js";
import type { Navigate } from "../router/useRoute.js";

vi.mock("./useChat.js", async (original) => ({
  ...(await original<typeof import("./useChat.js")>()),
  useChat: () => ({
    view: undefined, live: undefined, loading: false, problem: undefined, sending: false,
    send: async () => false, edit: async () => false, retry: async () => false, stop: () => undefined
  })
}));
vi.mock("../app/hooks.js", async (original) => ({
  ...(await original<typeof import("../app/hooks.js")>()),
  useMediaQuery: () => true
}));
vi.mock("./useGraphRuns.js", () => ({ useGraphRuns: () => ({ graphRuns: [], runTimes: new Map(), startedInGraph: new Set(), older: false }) }));
vi.mock("../presets/usePresets.js", async (original) => ({ ...(await original<typeof import("../presets/usePresets.js")>()), usePresets: () => ({ ref: null }) }));
vi.mock("../presets/RunSettingsBar.js", () => ({ RunSettingsBar: () => null }));
vi.mock("../threads/ThreadsRail.js", () => ({
  ThreadsRail: ({ navigate }: { readonly navigate: Navigate }) => (
    <aside data-testid="threads-rail">
      <button type="button" data-testid="pick" onClick={() => navigate({ kind: "thread", threadId: "thread_2", runId: undefined, xray: 0 })}>pick</button>
      <button type="button" data-testid="pick-shown" onClick={() => navigate({ kind: "thread", threadId: "thread_1", runId: undefined, xray: 0 })}>shown</button>
    </aside>
  )
}));

// The chat's modules take seconds to load on a busy machine. That is not part of what a test here may take: the first one ran out
// of time in its import, and the next then failed with it.
beforeAll(async () => { await import("./ChatView.js"); }, 60_000);

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
});

const frames = () => new Promise<void>((resolve) => { requestAnimationFrame(() => requestAnimationFrame(() => resolve())); });

describe("a conversation picked on a phone", () => {
  it("puts keyboard focus in the transcript of the conversation opened", async () => {
    const { ChatView } = await import("./ChatView.js");
    const { ConnectionProvider } = await import("../connection/ConnectionProvider.js");
    const { StudioConnection } = await import("../connection/connection.js");
    const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
    let settle: (() => void) | undefined;
    function Page(): ReactElement {
      const [route, setRoute] = useState<StudioPageRoute & { kind: "thread" }>({ kind: "thread", threadId: "thread_1", runId: undefined, xray: 0 });
      const [opening, setOpening] = useState(false);
      const navigate: Navigate = (next) => {
        if (next.kind !== "thread") return;
        setOpening(true);
        settle = () => { setRoute(next); setOpening(false); };
      };
      if (opening) return <main aria-busy="true">opening</main>;
      return (
        <ConnectionProvider connection={connection}>
          <ChatView route={route} entryId="support" navigate={navigate} theme="light" onThreadChange={() => undefined} title="Support" runnable onGraph={() => undefined} />
        </ConnectionProvider>
      );
    }
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => { root!.render(<Page />); });
    const pick = host.querySelector<HTMLButtonElement>('[data-testid="pick"]')!;
    pick.focus();
    await act(async () => { pick.click(); });
    await act(async () => { await frames(); });
    await act(async () => { settle?.(); });
    await act(async () => { await frames(); });
    const transcript = host.querySelector<HTMLElement>('[data-testid="chat-transcript"]');
    expect(transcript).not.toBeNull();
    expect(document.activeElement === transcript, "focus is in the transcript").toBe(true);
  });

  it("puts it there too when the conversation picked is the one already shown", async () => {
    const { ChatView } = await import("./ChatView.js");
    const { ConnectionProvider } = await import("../connection/ConnectionProvider.js");
    const { StudioConnection } = await import("../connection/connection.js");
    const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
    const route = { kind: "thread", threadId: "thread_1", runId: undefined, xray: 0 } as const;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <ConnectionProvider connection={connection}>
          <ChatView route={route} entryId="support" navigate={() => undefined} theme="light" onThreadChange={() => undefined} title="Support" runnable onGraph={() => undefined} />
        </ConnectionProvider>
      );
    });
    const pick = host.querySelector<HTMLButtonElement>('[data-testid="pick-shown"]')!;
    pick.focus();
    await act(async () => { pick.click(); });
    expect(document.activeElement === host.querySelector('[data-testid="chat-transcript"]'), "focus is in the transcript").toBe(true);
  });
});

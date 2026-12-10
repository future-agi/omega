// On a phone Chat's ⋯ offers "Show more choices" only when that row has a choice to show: the reasoning effort, where the
// model sends one, which the Run settings sheet holds as well. Where the reply was recorded is said under the transcript, not
// in this row, so with no effort the menu does not offer an item that opens an empty row.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { StudioChatView } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { ChatView } from "./ChatView.js";

const held = vi.hoisted(() => ({ model: undefined as string | undefined }));

vi.mock("./useChat.js", async (original) => ({
  ...(await original<typeof import("./useChat.js")>()),
  useChat: () => ({
    view: undefined, live: undefined, loading: false, problem: undefined, sending: false,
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
  useModelChoice: () => ({ chosen: held.model, models: [], choose: () => undefined })
}));
vi.mock("../presets/PresetPicker.js", async (original) => ({ ...(await original<typeof import("../presets/PresetPicker.js")>()), PresetPicker: () => null }));
vi.mock("../threads/ThreadsRail.js", async (original) => ({
  ...(await original<typeof import("../threads/ThreadsRail.js")>()),
  ThreadsRail: () => <aside data-testid="threads-rail" />
}));
vi.mock("./ChatMenu.js", () => ({
  ChatMenu: ({ runSettings }: { readonly runSettings?: unknown }) => <div data-testid="chat-menu-stub" data-more={runSettings === undefined ? "no" : "yes"} />
}));

const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
const page = () => renderToStaticMarkup(
  <ConnectionProvider connection={connection}>
    <ChatView route={{ kind: "thread", threadId: "thread_1", runId: undefined, xray: 0 }} entryId="support" navigate={() => undefined} theme="light"
      onThreadChange={() => undefined} title="Support" runnable onGraph={() => undefined} />
  </ConnectionProvider>
);

describe("Chat's ⋯ > Show more choices on a phone", () => {
  it("is not offered when the more row would show nothing", () => {
    held.model = "anthropic:claude";
    expect(page()).toContain('data-more="no"');
  });

  it("is offered when the model takes a reasoning effort", () => {
    held.model = "openai:gpt-5";
    const html = page();
    expect(html).toContain('data-more="yes"');
    expect(html).toMatch(/data-testid="run-settings-more"[^]*data-testid="chat-reasoning-effort"/);
  });
});

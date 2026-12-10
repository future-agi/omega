// Generative UI in a bridge entry's Chat: each UI message of the run's state `ui` key is drawn in a sandboxed frame
// beneath the chat message its metadata.message_id names; one that names no message follows the conversation; an
// entry with a failed or missing bundle shows a calm placeholder. Rendered under SSR as bridge-chat.test.tsx does.
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioProjectState, StudioRunView } from "@omega/studio-protocol/client";
import type { StudioEntryUi } from "@omega/studio-protocol";
import type { GraphRoute } from "../router/routes.js";
import { BridgeChatScreen } from "./BridgeChatScreen.js";

const held = vi.hoisted(() => ({
  project: { runs: {}, threads: {}, interrupts: {} } as StudioProjectState,
  run: undefined as unknown,
  entryUi: undefined as unknown,
  keys: [] as string[]
}));

vi.mock("../app/hooks.js", async (original) => ({
  ...await original<typeof import("../app/hooks.js")>(),
  useLoad: (key: string) => {
    held.keys.push(key);
    const value = key.startsWith("bridge-chat-ui:") ? held.entryUi : held.run;
    return value === undefined ? { state: "loading" } : { state: "ready", value };
  }
}));
vi.mock("../changes/ProjectProvider.js", async (original) => ({
  ...await original<typeof import("../changes/ProjectProvider.js")>(),
  useProject: () => ({ project: held.project, version: 0, live: true })
}));
vi.mock("../app/EntryView.js", async (original) => ({
  ...await original<typeof import("../app/EntryView.js")>(), EntryView: () => <div data-testid="entry-view-stub" />
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...await original<typeof import("../connection/ConnectionProvider.js")>(),
  useConnection: () => ({ connection: { api: {}, report: () => undefined }, epoch: 0, gate: { kind: "ready" } }),
  useLive: () => true
}));

const UI: StudioEntryUi = { bundles: [{ name: "graph", file: "src/ui.tsx", hash: "abc", js: "graph.js", css: null }], errors: [] };
const uiItem = (id: string, messageId: string | undefined, name = "RefundCard") =>
  ({ type: "ui", id, name, props: { order: 7 }, metadata: messageId === undefined ? {} : { message_id: messageId } });

const runView = (output: unknown): StudioRunView => ({
  id: "run_1", workflowId: "bridge", traceId: "t", status: "succeeded", createdAt: "", updatedAt: "", startedAt: "", endedAt: null,
  output: output as StudioRunView["output"], supersteps: 1, steps: [], checkpoints: [], threadId: "thread_1", entryId: "graph"
});
const messages = [
  { type: "human", id: "m1", content: "Refund order 7" },
  { type: "ai", id: "m2", content: "Refund ready for approval." },
  { type: "ai", id: "m3", content: "Anything else?" }
];

function render(): string {
  const route = { kind: "thread", threadId: "thread_1", runId: "run_1", xray: 0, view: "transcript" } as GraphRoute;
  return renderToStaticMarkup(<BridgeChatScreen entryId="graph" route={route} navigate={() => undefined} theme="light" onThreadChange={() => undefined} />);
}
/** The markup of each chat message, in order (the text between one message's start and the next). */
const messageChunks = (html: string) => html.split('data-testid="chat-message"').slice(1);

beforeEach(() => {
  held.project = { runs: {}, threads: {}, interrupts: {} };
  held.run = undefined;
  held.entryUi = UI;
  held.keys = [];
});

describe("generative UI in a bridge entry's chat", () => {
  it("reads the entry's UI list once for the entry", () => {
    held.run = runView({ messages, ui: [] });
    render();
    expect(held.keys).toContain("bridge-chat-ui:graph");
  });

  it("draws a UI message in a sandboxed frame beneath the chat message it names, and under no other", () => {
    held.run = runView({ messages, ui: [uiItem("ui_a", "m2")] });
    const chunks = messageChunks(render());
    expect(chunks).toHaveLength(3);
    expect(chunks[0]).not.toContain("<iframe");
    expect(chunks[1]).toContain("<iframe");
    expect(chunks[1]).toContain('sandbox="allow-scripts"');
    expect(chunks[1]).not.toContain("allow-same-origin");
    expect(chunks[1]).toContain('src="/studio/v1/ui-frame"');
    expect(chunks[1]).toContain("ui_a");
    const own = chunks[1] ?? "";
    expect(own.indexOf("Refund ready for approval.")).toBeLessThan(own.indexOf("<iframe"));
    expect(chunks[2]).not.toContain("<iframe");
  });

  it("keeps several UI messages of one chat message in state order", () => {
    held.run = runView({ messages, ui: [uiItem("ui_first", "m1"), uiItem("ui_second", "m1")] });
    const [first] = messageChunks(render());
    expect(first?.indexOf("ui_first")).toBeGreaterThan(-1);
    expect(first?.indexOf("ui_first")).toBeLessThan(first?.indexOf("ui_second") ?? -1);
  });

  it("draws a UI message that names no chat message after the conversation", () => {
    held.run = runView({ messages, ui: [uiItem("ui_loose", undefined)] });
    const html = render();
    // The last message's chunk runs to the end of the markup: read the messages up to the end of the conversation list.
    const conversation = html.slice(0, html.lastIndexOf("</ol>"));
    expect(conversation).toContain("Anything else?");
    expect(messageChunks(conversation).some((chunk) => chunk.includes("<iframe"))).toBe(false);
    expect(html.indexOf("<iframe")).toBeGreaterThan(html.lastIndexOf("</ol>"));
  });

  it("draws no frame for a run whose state has no ui key", () => {
    held.run = runView({ messages });
    expect(render()).not.toContain("<iframe");
  });

  it("shows a calm placeholder, not a frame, when the entry's UI failed to build", () => {
    held.run = runView({ messages, ui: [uiItem("ui_a", "m2")] });
    held.entryUi = { bundles: [], errors: [{ name: "graph", file: "src/ui.tsx", message: "boom" }] } satisfies StudioEntryUi;
    const html = render();
    expect(html).not.toContain("<iframe");
    expect(html).toContain('data-testid="gen-ui-placeholder"');
    expect(html).toContain("src/ui.tsx");
  });
});

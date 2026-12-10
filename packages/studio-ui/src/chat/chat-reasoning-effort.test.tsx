// Chat's "Reasoning effort": the chat bar offers the effort Run settings offers (same label, choices and help, shown only
// where the run's model sends one), and every message, edit and retry carries the choice as the run's reasoningEffort.
// RED first: only symbols the unchanged base has are imported by name; the new picker is read off its module.
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioChatView, StudioInfo, StudioRunView } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { ActionHost } from "../presets/actions.test-helpers.js";
import * as sheetModule from "../run-options/RunOptionsSheet.js";
import { REASONING_EFFORT_CHOICES, REASONING_EFFORT_HELP, REASONING_EFFORT_LABEL } from "../run-options/run-options.js";
import { useChat, type ChatControls } from "./useChat.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega dev", version: "test" },
  project: { name: "p", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: [],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: 262144 }
};
const view = { protocol: "studio-chat/1", threadId: "t", entryId: "e", leaf: "r1", transcript: [], transcriptHash: "sha256:0", navigation: [], activeRunId: null } as unknown as StudioChatView;
const run = { id: "r2", status: "queued" } as unknown as StudioRunView;

beforeEach(() => {
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn(), localStorage: { getItem: () => null, setItem: () => undefined } });
  vi.stubGlobal("document", { activeElement: null });
  vi.stubGlobal("fetch", vi.fn(async (): Promise<Response> => { throw new Error("Unexpected network request"); }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function writes(effort: unknown): Promise<{ send: unknown; edit: unknown; retry: unknown }> {
  const connection = new StudioConnection("http://127.0.0.1:4190", "local-test-key");
  vi.spyOn(connection.api, "info").mockResolvedValue(info);
  vi.spyOn(connection.api, "chat").mockResolvedValue(view);
  vi.spyOn(connection.api, "streamRun").mockReturnValue({ done: new Promise(() => undefined) } as unknown as ReturnType<typeof connection.api.streamRun>);
  const send = vi.spyOn(connection.api, "sendChatMessage").mockResolvedValue(run);
  const edit = vi.spyOn(connection.api, "editChatMessage").mockResolvedValue(run);
  const retry = vi.spyOn(connection.api, "retryChatReply").mockResolvedValue(run);
  let chat: ChatControls | undefined;
  const Probe = (): ReactElement | null => {
    // The seventh argument is the reasoning effort the chat bar chose.
    chat = (useChat as unknown as (...args: unknown[]) => ChatControls)("e", "t", undefined, () => undefined, undefined, undefined, effort);
    return null;
  };
  const host = new ActionHost(() => <ConnectionProvider connection={connection}><Probe /></ConnectionProvider>);
  try {
    await host.settle();
    await chat!.send("hello"); await host.settle();
    await chat!.edit("turn-1", "hello again"); await host.settle();
    await chat!.retry("r1"); await host.settle();
    return { send: send.mock.calls[0]![1], edit: edit.mock.calls[0]![2], retry: retry.mock.calls[0]![3] };
  } finally { host.unmount(); }
}

describe("Chat's reasoning effort", () => {
  it("send, edit and retry carry the effort the chat bar chose as the run's reasoningEffort", async () => {
    const sent = await writes("high");
    expect(sent.send).toMatchObject({ message: "hello", reasoningEffort: "high" });
    expect(sent.edit).toMatchObject({ message: "hello again", reasoningEffort: "high" });
    expect(sent.retry).toMatchObject({ reasoningEffort: "high" });
  });

  it("no effort chosen sends no reasoningEffort at all", async () => {
    const sent = await writes(undefined);
    for (const body of [sent.send, sent.edit, sent.retry]) expect(Object.hasOwn((body ?? {}) as object, "reasoningEffort")).toBe(false);
  });

  it("the chat bar's picker has Run settings' label, choices and help, and shows only where the run's model takes an effort", () => {
    const Picker = (sheetModule as Record<string, unknown>).ReasoningEffortPicker as ((props: Record<string, unknown>) => ReactElement | null) | undefined;
    expect(typeof Picker).toBe("function");
    const P = Picker!;
    // React escapes an apostrophe as &#x27;: compare the text as a reader sees it.
    const html = renderToStaticMarkup(<P id="chat-effort" shown value={undefined} onChange={() => undefined} />).replaceAll("&#x27;", "'");
    expect(html).toContain(REASONING_EFFORT_LABEL);
    expect(html).toContain(REASONING_EFFORT_HELP);
    for (const choice of REASONING_EFFORT_CHOICES) expect(html).toContain(`>${choice.label}</option>`);
    expect(html).toContain('data-testid="chat-reasoning-effort"');
    expect(renderToStaticMarkup(<P id="chat-effort" shown={false} value={undefined} onChange={() => undefined} />)).toBe("");
  });
});

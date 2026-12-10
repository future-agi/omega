import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioChatView, StudioInfo, StudioRunView } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { ActionHost } from "../presets/actions.test-helpers.js";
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

describe("chat with a chosen model", () => {
  it("chat send, edit and retry carry the chosen model", async () => {
    const connection = new StudioConnection("http://127.0.0.1:4190", "local-test-key");
    vi.spyOn(connection.api, "info").mockResolvedValue(info);
    vi.spyOn(connection.api, "chat").mockResolvedValue(view);
    vi.spyOn(connection.api, "streamRun").mockReturnValue({ done: new Promise(() => undefined) } as unknown as ReturnType<typeof connection.api.streamRun>);
    const send = vi.spyOn(connection.api, "sendChatMessage").mockResolvedValue(run);
    const edit = vi.spyOn(connection.api, "editChatMessage").mockResolvedValue(run);
    const retry = vi.spyOn(connection.api, "retryChatReply").mockResolvedValue(run);
    let chat: ChatControls | undefined;
    const Probe = (): ReactElement | null => {
      // The sixth argument is the model the chat bar chose.
      chat = (useChat as unknown as (...args: unknown[]) => ChatControls)("e", "t", undefined, () => undefined, undefined, "local:alt");
      return null;
    };
    const host = new ActionHost(() => <ConnectionProvider connection={connection}><Probe /></ConnectionProvider>);
    try {
      await host.settle();
      await chat!.send("hello"); await host.settle();
      await chat!.edit("turn-1", "hello again"); await host.settle();
      await chat!.retry("r1"); await host.settle();
      expect(send.mock.calls[0]![1]).toMatchObject({ message: "hello", model: "local:alt" });
      expect(edit.mock.calls[0]![2]).toMatchObject({ message: "hello again", model: "local:alt" });
      expect(retry.mock.calls[0]![3]).toMatchObject({ model: "local:alt" });
    } finally { host.unmount(); }
  });
});

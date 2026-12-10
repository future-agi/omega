// A chat view belongs to the conversation on screen: while another conversation's read is in flight,
// useChat hides the prior conversation's view, reports loading, and refuses sends so no message follows
// another conversation's reply.
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioChatView, StudioInfo, StudioRunView } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { ActionHost, deferred } from "../presets/actions.test-helpers.js";
import { sendAfter } from "./chat-model.js";
import { useChat, type ChatControls } from "./useChat.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega dev", version: "test" },
  project: { name: "p", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: [],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null },
  limits: { maxBodyBytes: 1048576, outputTruncationBytes: 262144 }
};
const viewOf = (threadId: string, leaf: string | null): StudioChatView => ({
  protocol: "studio-chat/1", threadId, entryId: "e", leaf, transcript: [], transcriptHash: "sha256:0", navigation: [], activeRunId: null
});
const viewB = viewOf("B", "run_b");
const viewA = viewOf("A", "run_a");
const run: StudioRunView = {
  id: "run_next", workflowId: "e", traceId: "", status: "queued",
  createdAt: "2026-11-30T00:00:00Z", updatedAt: "2026-11-30T00:00:00Z", startedAt: "2026-11-30T00:00:00Z", endedAt: null,
  output: null, supersteps: 0, steps: [], checkpoints: [], threadId: "A", entryId: "e"
};
const noop = () => undefined;

function mountChat(initialThread: string, readChat: (threadId: string, leaf?: string) => Promise<StudioChatView>) {
  const connection = new StudioConnection("http://127.0.0.1:4190", "local-test-key");
  vi.spyOn(connection.api, "info").mockResolvedValue(info);
  const chatRead = vi.spyOn(connection.api, "chat").mockImplementation(readChat);
  vi.spyOn(connection.api, "streamRun").mockReturnValue({ done: new Promise<void>(() => undefined), lastEventId: () => undefined, close: () => undefined });
  const sendChatMessage = vi.spyOn(connection.api, "sendChatMessage").mockResolvedValue(run);
  let threadId = initialThread;
  let controls: ChatControls | undefined;
  const Probe = ({ id }: { readonly id: string }): ReactElement | null => {
    controls = useChat("e", id, undefined, noop);
    return null;
  };
  const host = new ActionHost(() => <ConnectionProvider connection={connection}><Probe id={threadId} /></ConnectionProvider>);
  return {
    chatRead,
    sendChatMessage,
    get controls(): ChatControls {
      if (controls === undefined) throw new Error("useChat did not render");
      return controls;
    },
    async settle(): Promise<void> { await host.settle(); },
    async show(nextThread: string): Promise<void> {
      threadId = nextThread;
      host.render();
      await host.settle();
    },
    unmount(): void { host.unmount(); }
  };
}

beforeEach(() => {
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn(), localStorage: { getItem: () => null, setItem: () => undefined } });
  vi.stubGlobal("document", { activeElement: null });
  vi.stubGlobal("fetch", vi.fn(async (): Promise<Response> => { throw new Error("Unexpected network request"); }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("useChat view of the shown conversation", () => {
  it("hides the other conversation's view, reports loading, and refuses sends while the shown conversation's read is pending", async () => {
    const pendingA = deferred<StudioChatView>();
    const chat = mountChat("B", (id) => (id === "B" ? Promise.resolve(viewB) : pendingA.promise));
    try {
      await chat.settle();
      expect(chat.controls.view).toEqual(viewB);
      expect(chat.controls.loading).toBe(false);

      await chat.show("A");
      expect(chat.chatRead).toHaveBeenCalledWith("A", undefined);
      expect(chat.controls.view).toBeUndefined();
      expect(chat.controls.loading).toBe(true);
      expect(await chat.controls.send("hi")).toBe(false);
      expect(chat.sendChatMessage).not.toHaveBeenCalled();
    } finally { chat.unmount(); }
  });

  it("sends after the shown conversation's leaf once its read resolves after a thread switch", async () => {
    const pendingA = deferred<StudioChatView>();
    const chat = mountChat("B", (id) => (id === "B" ? Promise.resolve(viewB) : pendingA.promise));
    try {
      await chat.settle();
      await chat.show("A");
      expect(await chat.controls.send("hi")).toBe(false);
      expect(chat.sendChatMessage).not.toHaveBeenCalled();

      pendingA.resolve(viewA);
      await chat.settle();
      expect(chat.controls.view).toEqual(viewA);
      expect(chat.controls.loading).toBe(false);
      expect(await chat.controls.send("hi")).toBe(true);
      await chat.settle();

      expect(chat.sendChatMessage).toHaveBeenCalledTimes(1);
      expect(chat.sendChatMessage.mock.calls[0]?.[0]).toBe("A");
      expect(chat.sendChatMessage.mock.calls[0]?.[1]).toMatchObject({ message: "hi", after: sendAfter(viewA) });
      expect(chat.sendChatMessage.mock.calls[0]?.[1]?.after).toBe("run_a");
    } finally { chat.unmount(); }
  });

  it("sends after a single conversation's own leaf once read", async () => {
    const chat = mountChat("A", async () => viewA);
    try {
      await chat.settle();
      expect(chat.controls.view).toEqual(viewA);
      expect(chat.controls.loading).toBe(false);
      expect(await chat.controls.send("hi")).toBe(true);
      await chat.settle();

      expect(chat.sendChatMessage).toHaveBeenCalledTimes(1);
      expect(chat.sendChatMessage.mock.calls[0]?.[0]).toBe("A");
      expect(chat.sendChatMessage.mock.calls[0]?.[1]).toMatchObject({ message: "hi", after: sendAfter(viewA) });
      expect(chat.sendChatMessage.mock.calls[0]?.[1]?.after).toBe("run_a");
    } finally { chat.unmount(); }
  });
});

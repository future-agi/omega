// A chat as a file: what is read from the chat's own server, what the file holds and what it never holds, and which files are
// refused with which line. Pure; the page around it is in import-thread.test.tsx.
import { describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioHistoryPage, StudioThread } from "@omega/studio-protocol/client";
import {
  CHAT_FILE_NEWER,
  CHAT_FILE_NO_ENTRY,
  CHAT_FILE_NO_RUNS,
  CHAT_FILE_NOT_ONE,
  CHAT_FILE_NOT_WHOLE,
  CHAT_FILE_OLDER,
  CHAT_FILE_OPEN_TURN,
  CHAT_FILE_OWN_PROCESS,
  CHAT_FILE_TOO_LARGE,
  chatFileName,
  chatFileText,
  chatSaveUnavailable,
  parseChatFile,
  readChat,
  readChatFile,
} from "./chat-file.js";

const ORIGIN = "http://127.0.0.1:4190";
const point = (id: string, state: unknown = { step: id }) => ({
  id,
  phase: "after_superstep",
  superstep: 0,
  createdAt: "2026-11-16T00:00:00Z",
  completedNodeIds: ["answer"],
  scheduledNodeIds: [],
  matchedEdgeIds: [],
  nextNodeIds: [],
  state,
});
const item = (runId: string, id: string, state?: unknown) => ({
  runId,
  threadId: "thread_1",
  checkpoint: point(id, state),
});
const thread = (over: Partial<StudioThread> = {}): StudioThread => ({
  id: "thread_1",
  entryId: "support",
  name: "Refund question",
  metadata: { owner: "metadata-only-fixture" },
  status: "idle",
  runs: [],
  runCount: 2,
  lastRunId: null,
  lastRunStatus: null,
  createdAt: "2026-11-16T00:00:00Z",
  updatedAt: "2026-11-16T00:00:00Z",
  ...over,
});
/** A server that answers each `before` with its page, newest first. */
const server = (pages: Record<string, { items: unknown[]; before: string | null }>) => {
  const threadHistory = vi.fn(async (_id: string, page: { before?: string } = {}) => {
    const found = pages[page.before ?? ""];
    return { order: "newest_first", ...found } as unknown as StudioHistoryPage;
  });
  return { threadHistory } as unknown as Pick<StudioClient, "threadHistory"> & {
    threadHistory: typeof threadHistory;
  };
};
const TWO = {
  "": { items: [item("run_b", "b1"), item("run_b", "b0")], before: "c1" },
  c1: { items: [item("run_a", "a1"), item("run_a", "a0")], before: null },
};
const said = async (work: Promise<unknown>) =>
  work.then(
    () => "nothing refused",
    (error: Error) => error.message,
  );

describe("saving a chat", () => {
  it("reads every page and holds the runs oldest first, and nothing of the server, the key or the chat's metadata", async () => {
    const api = server(TWO);
    const chat = await readChat(api, thread(), ORIGIN);
    expect(api.threadHistory.mock.calls).toEqual([
      ["thread_1", { limit: 200 }],
      ["thread_1", { limit: 200, before: "c1" }],
    ]);
    const text = chatFileText(chat);
    expect(JSON.parse(text)).toEqual({
      format: "omega-studio-chat",
      version: 1,
      chat: {
        entryId: "support",
        name: "Refund question",
        source: { url: ORIGIN, threadId: "thread_1" },
        runs: [
          { runId: "run_a", checkpoints: [point("a0"), point("a1")] },
          { runId: "run_b", checkpoints: [point("b0"), point("b1")] },
        ],
      },
    });
    expect(text).not.toContain("metadata-only-fixture");
    expect(parseChatFile(text)).toEqual(chat);
  });

  it("keeps a run's checkpoint once when a fork's own copies make a page start again", async () => {
    const api = server({
      "": { items: [item("run_b", "b0"), item("run_a", "a1")], before: "a1" },
      a1: { items: [item("run_b", "b0"), item("run_a", "a1"), item("run_a", "a0")], before: null },
    });
    const chat = await readChat(api, thread(), ORIGIN);
    expect(chat.runs.map((run) => run.checkpoints.map(({ id }) => id))).toEqual([
      ["a0", "a1"],
      ["b0"],
    ]);
  });

  it("leaves out a name that is only the chat's id", async () => {
    const chat = await readChat(server(TWO), thread({ name: "thread_1" }), ORIGIN);
    expect(Object.hasOwn(chat, "name")).toBe(false);
  });

  it("saves nothing rather than a part, and nothing that no Studio would open", async () => {
    const loop = server({
      "": { items: [item("run_a", "a1")], before: "loop" },
      loop: { items: [item("run_a", "a0")], before: "loop" },
    });
    expect(await said(readChat(loop, thread(), ORIGIN))).toBe(CHAT_FILE_NOT_WHOLE);
    const many = Array.from({ length: 1001 }, (_, index) =>
      item(`run_${Math.floor(index / 11)}`, `c${index}`),
    );
    expect(
      await said(readChat(server({ "": { items: many, before: null } }), thread(), ORIGIN)),
    ).toBe(CHAT_FILE_TOO_LARGE);
    const long = [item("run_a", "a0", { text: "x".repeat(2_000_000) })];
    expect(
      await said(readChat(server({ "": { items: long, before: null } }), thread(), ORIGIN)),
    ).toBe(CHAT_FILE_TOO_LARGE);
    expect(
      await said(readChat(server({ "": { items: [], before: null } }), thread(), ORIGIN)),
    ).toBe(CHAT_FILE_NO_RUNS);
    expect(await said(readChat(server(TWO), thread({ entryId: null }), ORIGIN))).toBe(
      CHAT_FILE_NO_ENTRY,
    );
  });

  it("passes the server's own refusal on", async () => {
    const api = {
      threadHistory: async () => {
        throw new Error("Thread not found");
      },
    } as unknown as Pick<StudioClient, "threadHistory">;
    expect(await said(readChat(api, thread(), ORIGIN))).toBe("Thread not found");
  });

  it("is off for an agent whose chats no import takes, without turns, and while a turn goes on", () => {
    const done = [{ status: "succeeded" }, { status: "failed" }];
    expect(chatSaveUnavailable("agent", done)).toBeUndefined();
    expect(chatSaveUnavailable("workflow", done)).toBeUndefined();
    expect(chatSaveUnavailable(undefined, done)).toBeUndefined();
    expect(chatSaveUnavailable("bridge", done)).toBe(CHAT_FILE_OWN_PROCESS);
    expect(chatSaveUnavailable("omega-agent", done)).toBe(CHAT_FILE_OWN_PROCESS);
    expect(chatSaveUnavailable("agent", [])).toBe("No turns yet");
    for (const status of ["queued", "running", "waiting", "paused"])
      expect(chatSaveUnavailable("agent", [...done, { status }])).toBe(CHAT_FILE_OPEN_TURN);
  });

  it("names the file after the chat, in any script", () => {
    expect(chatFileName("Refund question!")).toBe("refund-question.chat.json");
    expect(chatFileName("../../etc/passwd")).toBe("etc-passwd.chat.json");
    expect(chatFileName("Größe: 42 €")).toBe("größe-42.chat.json");
    expect(chatFileName("返金の質問")).toBe("返金の質問.chat.json");
    expect(chatFileName("???")).toBe("chat.chat.json");
    expect(chatFileName("a".repeat(300))).toBe(`${"a".repeat(60)}.chat.json`);
  });
});

describe("opening a file", () => {
  const chat = {
    entryId: "support",
    source: { url: ORIGIN, threadId: "thread_1" },
    runs: [{ runId: "run_a", checkpoints: [point("a0")] }],
  };
  const file = (over: Record<string, unknown>) =>
    JSON.stringify({ format: "omega-studio-chat", version: 1, chat, ...over });
  const refused = (text: string) => {
    try {
      parseChatFile(text);
    } catch (error) {
      return (error as Error).message;
    }
    return "nothing refused";
  };

  it("takes what an import takes, and drops every other field", () => {
    const extra = {
      ...chat,
      key: "key-only-fixture",
      runs: [{ ...chat.runs[0], cost: 3 }],
      source: { ...chat.source, token: "token-only-fixture" },
    };
    expect(parseChatFile(file({ chat: extra, note: "mine" }))).toEqual(chat);
  });

  it("says that a newer and an older file cannot be opened here", () => {
    expect(refused(file({ version: 2 }))).toBe(CHAT_FILE_NEWER);
    expect(refused(file({ version: 2, chat: { other: "form" } }))).toBe(CHAT_FILE_NEWER);
    expect(refused(file({ version: 0 }))).toBe(CHAT_FILE_OLDER);
  });

  it.each([
    ["no JSON", "PK\u0003\u0004"],
    ["cut off", '{"format":"omega-studio-chat","version":1,"chat":{"entryId":"sup'],
    ["empty", ""],
    ["a list", "[]"],
    ["another program's JSON", JSON.stringify({ name: "package", version: "1.0.0" })],
    ["a version as text", file({ version: "1" })],
    ["no version", file({ version: undefined })],
    ["no chat", file({ chat: undefined })],
    ["no agent", file({ chat: { ...chat, entryId: " " } })],
    ["no place it was read", file({ chat: { ...chat, source: ORIGIN } })],
    ["no turns", file({ chat: { ...chat, runs: [] } })],
    ["a turn without checkpoints", file({ chat: { ...chat, runs: [{ runId: "run_a" }] } })],
    ["a turn that is null", file({ chat: { ...chat, runs: [null] } })],
  ])("refuses a file that is no saved chat: %s", (_, text) => {
    expect(refused(text)).toBe(CHAT_FILE_NOT_ONE);
  });

  it("measures what is sent, not how the file was laid out, and does not read a huge file", async () => {
    const wide = {
      ...chat,
      runs: [{ runId: "r", checkpoints: [point("a0", { rows: Array(90_000).fill(1) })] }],
    };
    const text = JSON.stringify({ format: "omega-studio-chat", version: 1, chat: wide }, null, 8);
    expect(text.length).toBeGreaterThan(2_000_000);
    expect(refused(text)).toBe("nothing refused");
    expect(
      refused(
        file({
          chat: {
            ...chat,
            runs: Array.from({ length: 101 }, (_, index) => ({
              runId: `run_${index}`,
              checkpoints: [point("a0")],
            })),
          },
        }),
      ),
    ).toBe(CHAT_FILE_TOO_LARGE);
    const read = vi.fn(async () => file({}));
    expect(await said(readChatFile({ size: 20_000_001, text: read }))).toBe(CHAT_FILE_TOO_LARGE);
    expect(read).not.toHaveBeenCalled();
    expect(await readChatFile({ size: 400, text: read })).toEqual(chat);
    const gone = async () => {
      throw new Error("NotReadableError");
    };
    expect(await said(readChatFile({ size: 400, text: gone }))).toBe(CHAT_FILE_NOT_ONE);
  });
});

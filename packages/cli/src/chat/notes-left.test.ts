/**
 * `omega memory erase --transcripts` of 1.12.0 and later, before 1.14.6, left what memory had noted of a chat. They are taken out once per
 * folder, and nothing else is: what is taken away by itself has to be of an erased chat for certain.
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { InMemoryMemoryStore, type MemoryRecord } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  forgetDeletedChatsLater,
  memoryWorkBegins,
  type NotesLeft,
  withoutDeletedChats,
} from "./deleted-chat-memory.js";
import { chatsMarkedDeleted } from "./deleted-chat-turns.js";
import { noteErasedChats, notesTaken } from "./erased-chats.js";
import { resolveSessionRecord } from "./session-controls.js";
import { cleanSessionSaveFixtures, sessionWorkspace } from "./session-save-fixture.test-helper.js";
import { ChatSessionStoreV2 } from "./session-store-v2.js";
import { createTrajectDbBridge } from "./trajectdb-bridge.js";

afterEach(cleanSessionSaveFixtures);

const chat = (last: number): string => `chat-0a1b2c3d-0000-4000-8000-00000000000${last}`;
const [OPEN, ERASED, SAVED, BY_HAND] = [1, 2, 3, 4].map(chat) as [string, string, string, string];
const LATER = "2099-01-01T00:00:00.000Z";

/** A folder in which `ERASED` was erased by an earlier version, `SAVED` is still there, and the file of `BY_HAND` was removed. */
async function folder(
  more: { readonly marks?: Record<string, string>; readonly userId?: string } = {},
) {
  const root = sessionWorkspace();
  const sessions = new ChatSessionStoreV2(path.join(root, "chat-sessions.json"));
  const agent = { id: "a", name: "a", instructions: "x", model: "echo", tools: [] };
  // A chat is saved with its first write, not when it opens.
  await sessions.update((await resolveSessionRecord(sessions, agent, SAVED, "shop", undefined)).id, {});
  const inner = new InMemoryMemoryStore();
  const note = (sessionId: string, content: string, other: Partial<MemoryRecord> = {}) =>
    inner.put({
      ...{ scope: "workspace", workspaceId: "shop", agentId: "omega-chat", content },
      ...{ tags: ["task-outcome"], importance: 0.3, metadata: { sessionId }, ...other },
    });
  const marked = new Map(Object.entries(more.marks ?? { [ERASED]: LATER, [SAVED]: LATER }));
  const told: string[] = [];
  /** A chat opens, is said something in, and has been open for a while. */
  const open = async (left: Partial<NotesLeft> = {}) => {
    const memory = withoutDeletedChats(inner);
    const marks = vi.fn(() => marked);
    forgetDeletedChatsLater(
      memory,
      sessions,
      { projectId: "shop", sessionId: () => OPEN },
      undefined,
      { marked: marks, userId: more.userId, tell: (line) => told.push(line) > 0, ...left },
    );
    const given = (await memory.list()).map(({ content }) => content).sort();
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      memoryWorkBegins(memory);
      vi.advanceTimersByTime(5_000);
    } finally {
      vi.useRealTimers();
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
    return { given, marks };
  };
  const file = path.join(root, "chat-sessions.v2", "erased-chats.json");
  const stored = async () => (await inner.list()).map(({ content }) => content).sort();
  return { file, sessions, note, open, stored, told };
}

describe("the notes of chats that an earlier version erased", () => {
  it("are kept from the first chat, taken out, and told of in one line", async () => {
    const { note, open, stored, told } = await folder();
    const sail = await note(ERASED, "sail to Oslo");
    await note(ERASED, "and back");
    await note(BY_HAND, "of a chat whose file somebody removed");
    await note(SAVED, "of a chat that is still there");
    await note("of-the-project", "of nobody's chat", { metadata: {} });
    await note(ERASED, "I like boats", { tags: ["user-fact"] });
    await note("x", "made of it", { metadata: { consolidatedFrom: [sail.id] } });
    const stays = [
      "I like boats",
      "of a chat that is still there",
      "of a chat whose file somebody removed",
      "of nobody's chat",
    ];
    expect((await open()).given).toEqual(stays);
    expect(await stored()).toEqual(stays);
    expect(told).toEqual([
      "Taken out of this folder's memory: 3 notes from erased chats. An earlier version of Omega had left them there when it erased the chats.",
    ]);
  });

  it("are looked for once in a folder, and by each user", async () => {
    const { file, sessions, note, open, told } = await folder();
    await note(ERASED, "sail to Oslo");
    await note(BY_HAND, "stays, and is named each time");
    expect((await open()).marks).toHaveBeenCalledTimes(1);
    expect((await open()).marks).not.toHaveBeenCalled();
    expect(told).toHaveLength(1);
    expect(told[0]).toContain("1 note from an erased chat. ");
    expect((await open({ userId: "anna" })).marks).toHaveBeenCalledTimes(1);
    // An erase writes the same file, and it is still known then.
    const write = async (to: string, value: unknown) => writeFileSync(to, JSON.stringify(value));
    await noteErasedChats(path.dirname(file), new Set(["one"]), write);
    const done = { isDone: true, untold: 0 };
    expect(await notesTaken(path.dirname(file), undefined)).toEqual(done);
    expect(await sessions.notesTaken("anna")).toEqual(done);
    expect(await sessions.notesTaken("ben")).toBeUndefined();
  });

  it("are looked for again when an earlier version has erased another chat meanwhile", async () => {
    const { file, note, open, stored, told } = await folder({
      marks: { [ERASED]: LATER, [BY_HAND]: LATER },
    });
    await note(ERASED, "sail to Oslo");
    await open();
    await note(BY_HAND, "ride to Rome");
    expect((await open()).marks).not.toHaveBeenCalled();
    // It knows nothing of what stands beside the chats in this file, and writes it without that.
    writeFileSync(file, JSON.stringify({ chats: [["0123456789abcdef", LATER]] }));
    await open();
    expect(await stored()).toEqual([]);
    expect(told).toHaveLength(2);
  });

  it("are told by the next chat when this one was closed before anybody read it", async () => {
    const { sessions, note, open, stored, told } = await folder();
    for (const text of ["sail to Oslo", "and back"]) await note(ERASED, text);
    await open({ tell: () => false });
    expect(await stored()).toEqual([]);
    expect(await sessions.notesTaken(undefined)).toEqual({ isDone: true, untold: 2 });
    await open();
    await open();
    expect(told).toEqual([expect.stringContaining("2 notes from erased chats. ")]);
    expect(await sessions.notesTaken(undefined)).toEqual({ isDone: true, untold: 0 });
  });

  it("are counted whole when the chat was closed while they were taken out", async () => {
    const { sessions, note, open, told } = await folder();
    await note(ERASED, "the last one of three");
    // What stands there while they go: two of them were gone already.
    await sessions.noteNotesTaken(undefined, { isDone: false, untold: 3 });
    await open();
    expect(told).toEqual([expect.stringContaining("3 notes from erased chats. ")]);
    expect(await sessions.notesTaken(undefined)).toEqual({ isDone: true, untold: 0 });
  });

  it("stay, and are looked for again, where nobody can say whether a mark is of this folder", async () => {
    const { sessions, note, open, stored } = await folder();
    await note(ERASED, "sail to Oslo");
    await open({ marked: () => undefined });
    expect(await stored()).toHaveLength(1);
    expect(await sessions.notesTaken(undefined)).toBeUndefined();
    await open();
    expect(await stored()).toEqual([]);
  });

  it("stay when they are newer than the erase, or when nobody marked it", async () => {
    const { note, open, stored, told } = await folder({
      marks: { [ERASED]: "2020-01-01T00:00:00.000Z" },
    });
    const first = await note(ERASED, "the chat went on after it was erased");
    await note("x", "made of it", { metadata: { consolidatedFrom: [first.id] } });
    await note(BY_HAND, "before 1.12.0 nothing was marked");
    expect((await open()).given).toHaveLength(3);
    expect(await stored()).toHaveLength(3);
    expect(told).toEqual([]);
  });

  it("are only kept from a chat that has nobody to tell, and wait for one that has", async () => {
    const { note, open, stored, told } = await folder();
    await note(ERASED, "sail to Oslo");
    expect((await open({ tell: undefined })).given).toEqual([]);
    expect(await stored()).toEqual(["sail to Oslo"]);
    await open();
    expect(await stored()).toEqual([]);
    expect(told).toHaveLength(1);
  });

  it("cost a folder without such a chat no look at the past turns", async () => {
    const { note, open } = await folder();
    await note(SAVED, "of a chat that is still there");
    expect((await open()).marks).not.toHaveBeenCalled();
  });
});

describe("the marks of erased chats", () => {
  const mark = (sessionId: string, workspace: string, at: string, more = {}) =>
    `${JSON.stringify({ deletedChat: { sessionId, workspace, at, ...more } })}\n`;

  it("count for their own folder and user, the newest one of each chat", () => {
    const root = sessionWorkspace();
    const [here, there] = [path.join(root, "here"), path.join(root, "there")];
    mkdirSync(here, { recursive: true });
    const env = { HOME: root, OMEGA_HOME: path.join(root, "home") };
    const storePath = path.join(root, "trajectories.jsonl");
    appendFileSync(
      storePath,
      [
        mark("one", here, "2026-02-01T00:00:00.000Z"),
        mark("one", here, "2026-01-01T00:00:00.000Z"),
        mark("two", there, "2026-02-01T00:00:00.000Z"),
        mark("three", here, "2026-02-01T00:00:00.000Z", { userId: "anna" }),
        mark("four", here, "some day"),
        '{"deletedChat":null}\n{"deletedChat":\n',
        `${JSON.stringify({ id: "t", goal: 'write "deletedChat"', sessionId: "five", workspace: here })}\n`,
      ].join(""),
    );
    const bridge = createTrajectDbBridge({ workspaceRoot: here, storePath, env });
    expect([...bridge.chatsMarkedDeleted!()!]).toEqual([["one", "2026-02-01T00:00:00.000Z"]]);
    const annas = createTrajectDbBridge({ workspaceRoot: here, storePath, env, userId: "anna" });
    expect([...annas.chatsMarkedDeleted!()!.keys()]).toEqual(["three"]);
    // In somebody else's home the stored name begins with `~`, as one of the own home does.
    const elsewhere = createTrajectDbBridge({
      workspaceRoot: "/home/another/shop",
      storePath,
      env,
    });
    expect(elsewhere.chatsMarkedDeleted!()).toBeUndefined();
    expect(chatsMarkedDeleted([path.join(root, "none.jsonl"), root], () => true).size).toBe(0);
    expect(readFileSync(storePath, "utf8")).toContain('"five"');
  });
});

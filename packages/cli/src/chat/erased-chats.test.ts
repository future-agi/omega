/** `omega memory erase --transcripts` on a chat that a window still has open: the window lets go of the messages as well. */
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentSpec, Message, ToolCall, ToolResult } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eraseChatSessions, listChatSessionRecords } from "../chat-session-erasure.js";
import { erasedChatAt, noteErasedChats } from "./erased-chats.js";
import { InstructionFileEvents } from "./instruction-file-events.js";
import {
  dropWhatWasDeleted,
  followDeletion,
  persistTranscript,
  resolveSessionRecord,
  restoreTranscript,
} from "./session-controls.js";
import { ChatSessionStoreV2 } from "./session-store-v2.js";
import { takeSharedSessionNotice } from "./shared-session.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-erased-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const SAID = "the boat is called Quokka";
const AGENT = { id: "omega-chat", name: "Omega", instructions: "", tools: [] };
const storePath = () => path.join(root, "chat-sessions.json");
const folder = () => path.join(root, "chat-sessions.v2");
const user = (content: string): Message => ({ role: "user", content });
const answer = (content: string): Message => ({ role: "assistant", content });

/** A window with a saved chat. */
async function openWindow() {
  const store = new ChatSessionStoreV2(storePath(), { notify: () => undefined });
  const record = await resolveSessionRecord(store, AGENT as unknown as AgentSpec, "mine", "p");
  const history: Message[] = [user(SAID), answer("Good name.")];
  const forgotten: string[] = [];
  let cleared = 0;
  followDeletion(
    store,
    history,
    () => {
      cleared += 1;
    },
    async ({ sessionId }) => {
      forgotten.push(sessionId);
      return "gone";
    },
  );
  expect(await persistTranscript(store, record.id, history)).toMatchObject({ saved: true });
  const saved = async () => {
    const now = await store.get(record.id);
    return now === undefined ? undefined : restoreTranscript(now).map(({ content }) => content);
  };
  return { store, id: record.id, history, forgotten, cleared: () => cleared, saved };
}

async function erase() {
  const receipts = path.join(root, "receipts");
  await mkdir(receipts, { recursive: true });
  const chats = await listChatSessionRecords(storePath());
  return await eraseChatSessions(storePath(), chats, receipts, {
    reason: "asked",
    requestedBy: "a test",
  });
}

/** Everything that is in the folder of the chats. */
async function onDisk(): Promise<string> {
  const names = await readdir(folder(), { recursive: true, withFileTypes: true });
  const files = names.filter((entry) => entry.isFile());
  const texts = files.map(({ parentPath, name }) => readFile(path.join(parentPath, name), "utf8"));
  return (await Promise.all(texts)).join("\n");
}

describe("a chat that is erased while a window has it open", () => {
  it("is gone from the window before its next message, which begins it anew", async () => {
    const { store, id, history, forgotten, cleared, saved } = await openWindow();
    const [receipt] = await erase();
    expect(receipt).toMatchObject({ erased: true, verified: true });
    const next = user("what is the boat called?");
    history.push(next);
    await dropWhatWasDeleted(store, id, next);
    expect(history).toEqual([next]);
    expect([cleared(), forgotten]).toEqual([1, ["mine"]]);
    const notice = takeSharedSessionNotice(store, id);
    expect(notice).toMatch(/^This chat was erased \(omega memory erase\)\. Its messages are gone/u);
    expect(notice).not.toContain("/delete");
    history.push(answer("I do not know."));
    expect(await persistTranscript(store, id, history)).toEqual({ saved: true });
    expect(await saved()).toEqual(["what is the boat called?", "I do not know."]);
    expect(await onDisk()).not.toContain("Quokka");
    expect(takeSharedSessionNotice(store, id)).toBeUndefined();
  });

  it("does not come back with the answer that was under way", async () => {
    const { store, id, history, saved } = await openWindow();
    history.push(user("and the other boat?"));
    await persistTranscript(store, id, history);
    await erase();
    history.push(answer(`Not Quokka, but Wombat.`));
    expect(await persistTranscript(store, id, history)).toEqual({ saved: true, isDeleted: true });
    expect([history, await saved()]).toEqual([[], []]);
    expect(await onDisk()).not.toMatch(/Quokka|Wombat|other boat/u);
    expect(takeSharedSessionNotice(store, id)).toContain("omega memory erase");
  });

  it("does not come back with the names of the files that the answer goes on to read", async () => {
    const { store, id, history } = await openWindow();
    const files = new InstructionFileEvents();
    files.restore("mine", (await store.get(id))!, store, root);
    await files.beginTurn("mine");
    await erase();
    await persistTranscript(store, id, history);
    const read = { ok: true, content: { path: "plans/quokka.md" } } as unknown as ToolResult;
    await files.record("mine", read, { id: "1", name: "file_read", arguments: {} } as ToolCall);
    await files.endTurn();
    expect(await onDisk()).not.toMatch(/quokka/iu);
  });

  it("counts as erased although the window begins it anew at once", async () => {
    const { store, id, history } = await openWindow();
    history.push(user("one more"));
    const working = { is: true };
    const saves = (async () => {
      while (working.is) await persistTranscript(store, id, [...history]);
    })();
    const [receipt] = await erase();
    working.is = false;
    await saves;
    expect(receipt).toMatchObject({ erased: true, loads: false, heldBy: [], verified: true });
    expect(await onDisk()).not.toContain("Quokka");
  });

  it("keeps its messages when the folder is only away for a moment", async () => {
    const { store, id, history, cleared, saved } = await openWindow();
    const away = path.join(root, "away");
    await rename(folder(), away);
    history.push(user("still here?"));
    await dropWhatWasDeleted(store, id, history.at(-1));
    expect([history.length, cleared()]).toEqual([3, 0]);
    await rm(folder(), { recursive: true, force: true });
    await rename(away, folder());
    expect(await persistTranscript(store, id, history)).toEqual({ saved: true });
    expect(await saved()).toEqual([SAID, "Good name.", "still here?"]);
  });

  it("is noted also when thousands of chats are erased at once", async () => {
    const write = async (file: string, value: unknown) =>
      await writeFile(file, JSON.stringify(value));
    const ids = (name: string) => Array.from({ length: 1_500 }, (_, n) => `${name}-${n}`);
    await noteErasedChats(root, new Set(ids("a")), write);
    await noteErasedChats(root, new Set(ids("b")), write);
    const known = async (id: string) => (await erasedChatAt(root, id)) !== undefined;
    expect(await Promise.all(["a-1499", "b-0", "b-1499", "c-0"].map(known))).toEqual([
      true,
      true,
      true,
      false,
    ]);
  });

  it("is noted without its id and without its words", async () => {
    const { id } = await openWindow();
    await erase();
    const noted = await readFile(path.join(folder(), "erased-chats.json"), "utf8");
    expect(noted).not.toMatch(/Quokka|mine/u);
    expect(noted).not.toContain(id);
  });
});

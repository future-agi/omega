// Saved messages that this version cannot read (a hand edit, another version, a partial copy): the chat goes on, and they stay on disk.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentSpec, JsonObject, JsonValue, Message } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  loadSessionTranscript,
  persistTranscript,
  resolveSessionRecord,
} from "./session-controls.js";
import { ChatSessionStoreV2 } from "./session-store-v2.js";

const AGENT: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "Chat.",
  model: "fixture",
};
const said = (content: string): Message[] => [
  { role: "user", content },
  { role: "assistant", content: `Noted: ${content}` },
];
const NOTE = /^Earlier messages of this session are saved in a form/u;

let root = "",
  id = "";
const open = (): ChatSessionStoreV2 =>
  new ChatSessionStoreV2(path.join(root, "chat-sessions.json"), { notify: () => undefined });
beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), "omega-unread-messages-"));
  const store = open();
  ({ id } = await resolveSessionRecord(store, AGENT, "s1", "shop"));
  await persistTranscript(store, id, [...said("first pangolin"), ...said("second okapi")]);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const onDisk = (): string => {
  const records = path.join(root, "chat-sessions.v2", "records");
  return readdirSync(records)
    .map((name) => readFileSync(path.join(records, name), "utf8"))
    .join("\n");
};
/** Puts `transcript` in the place of the saved messages, as another program would. */
const replaceSaved = async (change: (rows: JsonValue[]) => JsonValue): Promise<void> => {
  const store = open(),
    { transcript } = (await store.get(id))!.metadata as { transcript: JsonValue[] };
  await store.update(id, { metadata: { transcript: change(transcript) } as JsonObject });
};
/** Opens the session as a new chat does, sends two messages, and returns what the chat said first and has saved. */
const goOn = async (
  text: string,
): Promise<{
  note: string | undefined;
  saved: { transcript: unknown[]; unreadMessages?: unknown[] };
}> => {
  const store = open(),
    loaded = await loadSessionTranscript(store, "s1", "shop");
  if (!loaded.ok) throw new Error("the session was not found");
  const history = [...loaded.history, ...said(text)];
  await persistTranscript(store, id, history);
  await persistTranscript(store, id, [...history, ...said("and more")]);
  return {
    note: loaded.unreadNote,
    saved: (await open().get(id))!.metadata as { transcript: unknown[] },
  };
};

describe("saved messages that cannot be read", () => {
  it.each<[string, (rows: JsonValue[]) => JsonValue]>([
    ["an object", (rows) => Object.fromEntries(rows.map((row, at) => [String(at), row]))],
    ["a text", (rows) => JSON.stringify(rows)],
  ])("stay in the session's file when the list is %s", async (_, change) => {
    await replaceSaved(change);
    const first = await goOn("third quokka");
    expect(first.note).toMatch(NOTE);
    expect(first.saved.transcript).toHaveLength(4);
    expect(first.saved.unreadMessages).toHaveLength(1);
    const second = await goOn("fourth narwhal");
    expect(second.note).toMatch(NOTE);
    expect(second.saved.unreadMessages).toHaveLength(1);
    for (const word of ["pangolin", "okapi", "quokka", "narwhal"]) expect(onDisk()).toContain(word);
  });

  it("stay in the file, each once, when only some of the list cannot be read", async () => {
    await replaceSaved((rows) => [
      rows[0]!,
      { role: "assistant", content: [{ type: "text", text: "Noted: first pangolin" }] },
      "second okapi",
      { role: "system", content: "an older release saved this" },
    ]);
    const { note, saved } = await goOn("third quokka");
    expect(note).toMatch(NOTE);
    expect(saved.transcript).toHaveLength(5);
    expect(saved.unreadMessages).toEqual([
      { role: "assistant", content: [{ type: "text", text: "Noted: first pangolin" }] },
      "second okapi",
    ]);
    expect((await goOn("fourth narwhal")).saved.unreadMessages).toHaveLength(2);
  });

  it("go with the messages that the chat is told to delete", async () => {
    await replaceSaved((rows) => ({ rows }));
    await goOn("third quokka");
    await persistTranscript(open(), id, [], undefined, { replace: true });
    for (const word of ["pangolin", "okapi", "quokka"]) expect(onDisk()).not.toContain(word);
  });

  it("are not spoken of when every message can be read", async () => {
    const { note, saved } = await goOn("third quokka");
    expect(note).toBeUndefined();
    expect(saved).not.toHaveProperty("unreadMessages");
  });
});

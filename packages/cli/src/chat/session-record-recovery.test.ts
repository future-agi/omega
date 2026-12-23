import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentSpec, Message } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eraseChatSessions } from "../chat-session-erasure.js";
import {
  SESSION_DELETED_ELSEWHERE_NOTICE,
  SESSION_SAVED_AGAIN_NOTICE,
  createForkedSession,
  persistSessionTitle,
  persistTranscript,
  persistTranscriptToRecord,
  resolveSessionRecord,
  restoreSessionTitle,
  restoreTranscript,
} from "./session-controls.js";
import { rememberSessionRecord } from "./session-record-recovery.js";
import { ChatSessionStoreV2, deleteChatSessionRecord } from "./session-store-v2.js";
import {
  bindLiveChatSession,
  chatSessionLossLine,
  currentLiveChatSessionLoss,
  liveChatSessionLoss,
  liveChatSessionRef,
  switchLiveChatSession,
} from "./session-switch.js";

const AGENT: AgentSpec = { id: "a", name: "A", model: "m", instructions: "i" };
const turn = (text: string): Message[] => [
  { role: "user", content: text },
  { role: "assistant", content: `re: ${text}` },
];

describe("a chat whose saved record is removed while it runs", () => {
  let root: string;
  let storePath: string;
  let store: ChatSessionStoreV2;
  let recordId: string;
  // Another window: its own store over the same files.
  const otherWindow = () => new ChatSessionStoreV2(storePath, { notify: () => undefined });
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "omega-removed-record-"));
    storePath = path.join(root, ".omega", "chat-sessions.json");
    store = otherWindow();
    const record = await resolveSessionRecord(store, AGENT, "chat-open", "project-a");
    recordId = record.id;
    rememberSessionRecord(store, record);
    bindLiveChatSession(store, { sessionId: "chat-open", recordId });
    await persistTranscript(store, recordId, turn("one"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("saves the whole chat again under its session id with the next turn, and says so", async () => {
    await persistSessionTitle(store, recordId, "Release notes");
    const lastMessageAt = (await store.get(recordId))!.metadata?.lastMessageAt as string;
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await otherWindow().removeSessionRecords([recordId])).toBe(1); // a session limit
    const history = [...turn("one"), ...turn("two")];
    expect(await persistTranscript(store, recordId, history)).toEqual({
      saved: true,
      notice: SESSION_SAVED_AGAIN_NOTICE,
    });

    const reopened = (await otherWindow().findBySessionId("chat-open"))!;
    expect(restoreTranscript(reopened)).toEqual(history);
    expect(restoreSessionTitle(reopened)).toBe("Release notes");
    expect((reopened.metadata?.lastMessageAt as string) > lastMessageAt).toBe(true);
    expect(liveChatSessionRef(store)).toEqual({ sessionId: "chat-open", recordId: reopened.id });
    expect(liveChatSessionLoss(store)).toBeUndefined();
    // Later turns, also those still holding the first record id, go to the same record.
    expect(
      await persistTranscriptToRecord(store, recordId, [...history, ...turn("three")]),
    ).toMatchObject({ saved: true });
    expect(await persistTranscript(store, recordId, [...history, ...turn("three")])).toEqual({
      saved: true,
    });
    expect(await otherWindow().list()).toHaveLength(1);
  });

  it("does the same for a fork that was removed before its first turn", async () => {
    const fork = await createForkedSession(
      store,
      AGENT,
      "chat-open",
      "project-a",
      turn("one"),
      "chat-fork",
    );
    await otherWindow().removeSessionRecords([fork.durableRunId!]);
    expect(await persistTranscriptToRecord(store, fork.durableRunId!, turn("fork"))).toMatchObject({
      saved: true,
    });
    expect(restoreTranscript((await otherWindow().findBySessionId("chat-fork"))!)).toEqual(
      turn("fork"),
    );
    expect(liveChatSessionRef(store)).toEqual({ sessionId: "chat-open", recordId });
  });

  it("does not bring back a session this chat deleted, and reports no failure for it", async () => {
    expect(await deleteChatSessionRecord(store, recordId)).toBe(true);
    expect(await persistTranscriptToRecord(store, recordId, turn("late"))).toEqual({
      saved: false,
    });
    expect(await otherWindow().list()).toEqual([]);
  });

  it.each<[string, () => Promise<unknown>]>([
    ["/delete in another window", () => otherWindow().deleteRecord(recordId)],
    [
      "omega memory erase",
      async () =>
        eraseChatSessions(storePath, [(await store.get(recordId))!], root, {
          reason: "test",
          requestedBy: "test",
          env: { OMEGA_HOME: root },
        }),
    ],
  ])("writes nothing of the session again after %s, and says so", async (_name, remove) => {
    await persistTranscript(store, recordId, turn("pangolin"));
    await remove();
    const history = [...turn("pangolin"), ...turn("two")];
    for (let write = 0; write < 2; write += 1)
      expect(await persistTranscript(store, recordId, history)).toEqual({
        saved: false,
        warning: SESSION_DELETED_ELSEWHERE_NOTICE,
      });
    const fork = await createForkedSession(store, AGENT, "chat-open", "project-a", history, "copy");
    expect(fork).toMatchObject({ ok: false, reason: SESSION_DELETED_ELSEWHERE_NOTICE });
    expect(await otherWindow().list()).toEqual([]);
    const files = (await readdir(root, { recursive: true, withFileTypes: true })).filter((entry) =>
      entry.isFile(),
    );
    for (const { parentPath, name } of files)
      expect(await readFile(path.join(parentPath, name), "utf8"), name).not.toContain("pangolin");
    // The chat goes on in a new session, which is saved.
    const next = await resolveSessionRecord(store, AGENT, "chat-next", "project-a");
    switchLiveChatSession(store, { sessionId: "chat-next", recordId: next.id });
    expect(await persistTranscript(store, recordId, turn("three"))).toEqual({ saved: true });
  });

  it("claims no saved session while the record is gone", async () => {
    expect(currentLiveChatSessionLoss()).toBeUndefined();
    await otherWindow().deleteRecord(recordId);
    expect(currentLiveChatSessionLoss()).toBe("record-removed");
    expect(chatSessionLossLine("record-removed", "chat-open")).toContain("session not saved");
  });

  it("claims no fully saved session after a failed write, until one works", async () => {
    const updateFrom = store.updateFrom.bind(store);
    store.updateFrom = async () => {
      throw new Error("ENOSPC: no space left on device");
    };
    expect(await persistTranscript(store, recordId, turn("two"))).toEqual({
      saved: false,
      warning: "not saved to session transcript: write failed",
    });
    expect(liveChatSessionLoss(store)).toBe("last-save-failed");
    expect(chatSessionLossLine("last-save-failed", "chat-open")).toContain(
      "omega chat --session chat-open can miss the latest turns",
    );
    store.updateFrom = updateFrom;
    await persistTranscript(store, recordId, turn("two"));
    expect(liveChatSessionLoss(store)).toBeUndefined();
  });
});

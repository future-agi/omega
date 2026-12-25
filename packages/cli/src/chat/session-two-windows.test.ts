// Two windows on one saved chat, each with its own store object on the same files, as two omega processes have.
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentSpec, DurableRunStore, Message } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  createForkedSession,
  persistSessionTitle,
  persistTranscript,
  persistTranscriptForRestart,
  restoreTranscript,
} from "./session-controls.js";
import { createChatSessionRuntime } from "./session-runtime.js";
import { ChatSessionStoreV2 } from "./session-store-v2.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const agent: AgentSpec = {
  id: "omega-chat",
  name: "omega chat",
  model: "fixture",
  instructions: "",
};
const turns = (...texts: string[]): Message[] =>
  texts.map((content, index) => ({ role: index % 2 === 0 ? "user" : "assistant", content }));

interface Window {
  readonly store: DurableRunStore;
  readonly id: string;
  readonly history: Message[];
}
function openWindow(root: string): Promise<Window> {
  const store = new ChatSessionStoreV2(path.join(root, "sessions.v2"));
  return createChatSessionRuntime({
    args: ["--session", "chat-1", "--project", "p1"],
    workspaceRoot: root,
    io: { sessionStore: store },
    agent,
    rsiEnabled: false,
  }).then((opened) => ({
    store: opened.sessionStore,
    id: opened.sessionRecord.id,
    history: opened.history,
  }));
}
async function answer(window: Window, ...texts: string[]): Promise<void> {
  window.history.push(...turns(...texts));
  expect(await persistTranscript(window.store, window.id, window.history)).toEqual({ saved: true });
}
const restart = (window: Window): ReturnType<typeof persistTranscriptForRestart> =>
  persistTranscriptForRestart(window.store, window.id, window.history);
async function onDisk(window: Window): Promise<readonly unknown[]> {
  return restoreTranscript((await window.store.get(window.id))!).map((message) => message.content);
}
/** Window A with one turn, and window B opened on the same chat after it. */
async function two(): Promise<{ readonly a: Window; readonly b: Window }> {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-two-windows-"));
  roots.push(root);
  const a = await openWindow(root);
  await answer(a, "morning", "ok");
  const b = await openWindow(root);
  expect(b.history).toHaveLength(2);
  return { a, b };
}

describe("the save of a chat that starts again, while another window has it open too", () => {
  it("keeps the other window's newer turns when this one has nothing of its own to save", async () => {
    const { a, b } = await two();
    await answer(b, "afternoon", "done");
    expect(await restart(a)).toEqual({ saved: true, changedElsewhere: true });
    expect(await onDisk(a)).toEqual(["morning", "ok", "afternoon", "done"]);
  });

  it("does the same in a window that only opened the chat and never wrote to it", async () => {
    const { a, b } = await two();
    expect(await restart(b)).toEqual({ saved: true });
    await answer(a, "afternoon", "done");
    expect(await restart(b)).toEqual({ saved: true, changedElsewhere: true });
    expect(await onDisk(b)).toEqual(["morning", "ok", "afternoon", "done"]);
  });

  it("saves what is new in both windows, one after the other", async () => {
    const { a, b } = await two();
    await answer(b, "afternoon", "done");
    a.history.push(...turns("only here", "yes"));
    expect(await restart(a)).toEqual({ saved: true, changedElsewhere: true });
    expect(await onDisk(a)).toEqual(["morning", "ok", "afternoon", "done", "only here", "yes"]);
  });

  it("does the same when the two windows took turns", async () => {
    const { a, b } = await two();
    for (const n of [1, 2, 3]) {
      await answer(b, `b${n}`, "yes");
      await answer(a, `a${n}`, "yes");
    }
    for (const window of [b, a])
      expect(await restart(window)).toEqual({ saved: true, changedElsewhere: true });
    expect(await onDisk(a)).toEqual([
      "morning",
      "ok",
      ...[1, 2, 3].flatMap((n) => [`b${n}`, "yes", `a${n}`, "yes"]),
    ]);
  });

  it("refuses when the other window has folded into a summary what this one still shows, and a fork keeps it", async () => {
    const { a, b } = await two();
    b.history.splice(0, 2, ...turns("a summary", "ok"));
    await persistTranscript(b.store, b.id, b.history);
    expect(await restart(a)).toEqual({ saved: false, changedElsewhere: true });
    expect(await onDisk(a)).toEqual(["a summary", "ok"]);
    const fork = await createForkedSession(a.store, agent, "chat-1", "p1", a.history, "");
    expect(await restart({ ...a, id: fork.durableRunId! })).toEqual({ saved: true });
    expect(await onDisk({ ...a, id: fork.durableRunId! })).toEqual(["morning", "ok"]);
  });

  it("says that the other window deleted the chat, until that window writes in it again", async () => {
    const { a, b } = await two();
    b.history.length = 0;
    await persistTranscript(b.store, b.id, b.history);
    const { metadata } = (await b.store.get(b.id))!;
    await b.store.update(b.id, {
      metadata: { ...metadata, deletedAt: "2026-12-23T00:00:00.000Z" },
    });
    expect(await restart(a)).toEqual({
      saved: false,
      changedElsewhere: true,
      deletedElsewhere: true,
    });
    await answer(b, "new", "ok");
    expect(await restart(a)).toEqual({ saved: false, changedElsewhere: true });
  });

  it("saves what is not saved yet when no other window changed the chat", async () => {
    const { a, b } = await two();
    a.history.push(...turns("more", "yes"));
    await persistSessionTitle(b.store, b.id, "a new title"); // changes the record, not the chat
    expect(await restart(a)).toEqual({ saved: true });
    expect(await onDisk(a)).toEqual(["morning", "ok", "more", "yes"]);
  });

  // The record holds these masked. The window still shows them as they were typed.
  const sample = "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5";
  const pem = (kind: string): string => `-----${kind} PRIVATE KEY-----`;
  it.each([
    ["a database address", "DATABASE_URL=postgres://app:hunter22@db.local:5432/app"],
    ["a Bearer header", `curl -H 'Authorization: Bearer ${sample}'`],
    ["a GitHub key", `clone with ghp_${sample}`],
    ["an AWS key", `AKIA${"ABCDEFGH12345678"} is denied`],
    ["a JWT", `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.${sample}`],
    ["a private key", `${pem("BEGIN")}\n${sample}\n${pem("END")}`],
  ])("does not take its own chat for another window's when it holds %s", async (_name, text) => {
    const { a, b } = await two();
    await answer(a, text, "noted");
    expect(await onDisk(a)).not.toContain(text);
    expect(await restart(a)).toEqual({ saved: true });
    a.history.push(...turns("a turn that was not saved", "yes"));
    expect(await restart(a)).toEqual({ saved: true });
    expect(await onDisk(a)).toContain("a turn that was not saved");
    // The other window goes on from the masked text, and saves it again.
    const late = await openWindow(roots.at(-1)!);
    await answer(late, "from the other window", "ok");
    expect(await restart(a)).toEqual({ saved: true, changedElsewhere: true });
    expect(await restart(b)).toEqual({ saved: true, changedElsewhere: true });
  });
});

/** The names of the files that Omega read in a chat go with it. */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentSpec, Message, ToolCall, ToolResult } from "@omega/core";
import { afterEach, beforeEach, expect, it } from "vitest";
import { InstructionFileEvents } from "./instruction-file-events.js";
import { persistTranscript, resolveSessionRecord } from "./session-controls.js";
import { ChatSessionStoreV2 } from "./session-store-v2.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-file-names-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const AGENT = { id: "omega-chat", name: "Omega", instructions: "", tools: [] };

it("a deleted chat keeps no name of a file, and a file that is read later is known again", async () => {
  const store = new ChatSessionStoreV2(path.join(root, "chat-sessions.json"), {
    notify: () => undefined,
  });
  const { id } = await resolveSessionRecord(store, AGENT as unknown as AgentSpec, "mine", "p");
  const events = async () => {
    const files = new InstructionFileEvents();
    files.restore("mine", (await store.get(id))!, store, root);
    await files.beginTurn("mine");
    return files;
  };
  const read = async (files: InstructionFileEvents, name: string) => {
    const result = { ok: true, content: { path: name } } as unknown as ToolResult;
    await files.record("mine", result, { id: "1", name: "file_read", arguments: {} } as ToolCall);
    await files.endTurn();
  };
  const onDisk = async () => await readFile(store.chatFile(id).file, "utf8");
  const history: Message[] = [{ role: "user", content: "read the plan" }];
  await persistTranscript(store, id, history);
  await read(await events(), "plans/quokka.md");
  await persistTranscript(store, id, history);
  expect(await onDisk()).toContain("plans/quokka.md");
  const deletedAt = new Date().toISOString();
  await persistTranscript(store, id, [], undefined, { replace: true, deletedAt });
  expect(await onDisk()).not.toContain("quokka");
  expect((await events()).touchedPaths).toEqual([]);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await read(await events(), "plans/wombat.md");
  expect(await onDisk()).toContain("plans/wombat.md");
});

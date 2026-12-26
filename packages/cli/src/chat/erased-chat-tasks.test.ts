/**
 * `omega memory erase` takes the background tasks of a chat with it. The window that has the chat open begins it anew in an empty
 * record, and still lists them: nothing of them may be written there again. After `/delete` they stay, as the receipt says.
 */
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentSpec, InMemoryDurableRunStore, Message } from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { memoryCommand } from "../memory-command.js";
import { deleteTranscript } from "./delete-transcript.js";
import {
  createLaneFixture,
  reply,
  ScriptedProvider,
  settle,
} from "./lane-runtime-fixture.test-helper.js";
import { persistTranscript, resolveSessionRecord } from "./session-controls.js";
import { ChatSessionStoreV2 } from "./session-store-v2.js";

const AGENT = { id: "omega-chat", name: "Omega", instructions: "" } as AgentSpec;
let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-erased-tasks-"));
  vi.stubEnv("OMEGA_HOME", path.join(root, "home"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

/** A window with a chat in which one background task has ended. */
async function windowWithEndedTask() {
  const sessions = path.join(root, ".omega", "chat-sessions.json");
  const sessionStore = new ChatSessionStoreV2(sessions, { notify: () => undefined });
  const { id } = await resolveSessionRecord(sessionStore, AGENT, "lane-session", "p", undefined);
  const history: Message[] = [{ role: "user", content: "hello" }];
  await persistTranscript(sessionStore, id, history);
  const provider = new ScriptedProvider([reply("the wombat"), reply("the numbat")]);
  const { runtime } = await createLaneFixture({
    provider,
    sessionStore: sessionStore as unknown as InMemoryDurableRunStore,
    sessionRecord: (await sessionStore.get(id))!,
  });
  const ask = async (task: string): Promise<void> => {
    await runtime.startBackgroundTaskFromTool({ agentId: "researcher", task });
    await settle(runtime);
  };
  await ask("look for the quokka");
  const saved = async (): Promise<string[]> => {
    const files = await readdir(path.join(root, ".omega"), {
      recursive: true,
      withFileTypes: true,
    });
    const read = files
      .filter((file) => file.isFile())
      .map(async (file) => await readFile(path.join(file.parentPath, file.name), "utf8"));
    const text = (await Promise.all(read)).join("\n");
    return ["quokka", "wombat", "kiwi", "numbat"].filter((word) => text.includes(word));
  };
  /** The window writes on in the chat, and learns of what happened to it. */
  const goOn = async (at: string): Promise<void> => {
    await persistTranscript(sessionStore, id, [{ role: "user", content: "and now" }]);
    await runtime.chatWasDeleted!("lane-session", at);
  };
  return { sessions, sessionStore, id, history, runtime, ask, saved, goOn };
}

it("an erase leaves nothing of an ended task, also when the window writes on", async () => {
  const { sessions, sessionStore, id, runtime, ask, saved, goOn } = await windowWithEndedTask();
  expect(await saved()).toEqual(["quokka", "wombat"]);
  const io = { stdout: { write: () => true }, stdin: [] };
  const files = ["--session-store", sessions, "--store", path.join(root, "memory.json")];
  const args = ["erase", "--sessions", "lane-session", "--transcripts", ...files];
  args.push("--receipt-dir", path.join(root, "receipts"));
  expect(await memoryCommand(args, io as unknown as Parameters<typeof memoryCommand>[1])).toBe(0);
  expect(await saved()).toEqual([]);

  await goOn(new Date().toISOString());
  expect((await sessionStore.get(id))!.metadata!["erased"]).toBe(true);
  expect(await saved()).toEqual([]);
  expect(runtime.tasks.map((task) => task.id)).toEqual(["bg-1"]); // /tasks still shows it here

  // One that begins in the new chat is saved, and brings nothing of the old one along.
  await new Promise((resolve) => setTimeout(resolve, 5));
  await ask("look for the kiwi");
  expect(await saved()).toEqual(["kiwi", "numbat"]);
});

it("/delete leaves the ended task to the person, as before", async () => {
  const { sessionStore, id, history, saved, goOn } = await windowWithEndedTask();
  const deletedAt = new Date().toISOString();
  await deleteTranscript(sessionStore, id, history, undefined, deletedAt);
  await goOn(deletedAt);
  expect(await saved()).toEqual(["quokka", "wombat"]);
});

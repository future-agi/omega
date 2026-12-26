/**
 * `omega memory erase --transcripts` while a background task of an open window still sends the messages of a chat session to its
 * model: the erase cannot stop it, so it erases nothing and says which task it is. On the real stores, in a folder of its own.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentSpec } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { thisProcess } from "./chat/lane-checkout-marks.js";
import { registerLiveSession } from "./chat/live-sessions.js";
import {
  type ChatSessionBackgroundTaskRecord,
  persistBackgroundTaskRecords,
  persistTranscript,
  resolveSessionRecord,
} from "./chat/session-controls.js";
import { ChatSessionStoreV2 } from "./chat/session-store-v2.js";
import { memoryCommand } from "./memory-command.js";

const AGENT = { id: "omega-chat", name: "Omega", instructions: "" } as AgentSpec;
const SAID = "the boat is called Quokka";
let root: string;
const ends: (() => void)[] = [];
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-erase-at-work-"));
  vi.stubEnv("OMEGA_HOME", path.join(root, "home"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const end of ends.splice(0)) end();
  await rm(root, { recursive: true, force: true });
});

/** A folder with the chats "mine" and "other". The window that was opened with "mine" runs `tasks`. */
async function folderWith(tasks: readonly Partial<ChatSessionBackgroundTaskRecord>[]) {
  const sessions = path.join(root, ".omega", "chat-sessions.json");
  const store = new ChatSessionStoreV2(sessions, { notify: () => undefined });
  for (const chat of ["mine", "other"]) {
    const record = await resolveSessionRecord(store, AGENT, chat, "project", undefined);
    await persistTranscript(store, record.id, [{ role: "user", content: `${SAID} (${chat})` }]);
    if (chat !== "mine") continue;
    const given = tasks.map((task, index) => ({
      id: `bg-${index + 1}`,
      target: "researcher",
      task: "count the files",
      status: "running" as const,
      startedAt: new Date(Date.now() + 1_000).toISOString(),
      carriedTurns: 1,
      ...task,
    }));
    await persistBackgroundTaskRecords(store, record.id, given);
  }
  const erase = async (chat: string, ...more: string[]) => {
    const said: string[] = [];
    const io = { stdout: { write: (text: string) => said.push(text) }, stdin: [] };
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((text) => {
      said.push(String(text));
      return true;
    });
    const files = ["--session-store", sessions, "--store", path.join(root, "memory.json")];
    const args = ["erase", "--sessions", chat, "--transcripts", ...files, ...more];
    const code = await memoryCommand(args, io as unknown as Parameters<typeof memoryCommand>[1]);
    spy.mockRestore();
    return { code, said: said.join("") };
  };
  const isThere = async (chat: string) =>
    JSON.stringify(await store.list()).includes(`${SAID} (${chat})`);
  return { erase, isThere };
}

/** Another program that runs, with a window open in the folder that shows the chat `sessionId`. */
function openWindow(sessionId = "mine"): void {
  const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const entry = registerLiveSession({
    sessionId,
    workspace: root,
    surface: "fullscreen",
    pid: other.pid!,
  });
  ends.push(() => {
    entry.close();
    other.kill("SIGKILL");
  });
}

describe("an erase while a background task works with the messages of the chat", () => {
  it("erases nothing, and names the task and not its words", async () => {
    const { erase, isThere } = await folderWith([{ chat: "mine" }]);
    openWindow();
    const { code, said } = await erase("mine");
    expect(code).toBe(1);
    expect(said).toContain(
      "1 background task still works with the messages of a chat session in an open window: bg-1 (session mine). Nothing was erased.",
    );
    expect(said).not.toContain("count the files");
    expect(await isThere("mine")).toBe(true);
    const asJson = JSON.parse((await erase("mine", "--json")).said);
    expect(JSON.stringify(asJson)).toContain("MEMORY_ERASE_CHAT_AT_WORK");
    const dry = await erase("mine", "--dry-run");
    expect(dry.code).toBe(0);
    expect(dry.said).toContain("bg-1 (session mine)");
  });

  it("finds a task of the chat in the record of the one that its window was opened with", async () => {
    const { erase, isThere } = await folderWith([{ chat: "other" }]);
    openWindow();
    expect((await erase("other")).said).toContain("bg-1 (session other)");
    expect(await isThere("other")).toBe(true);
    expect((await erase("mine")).code).toBe(0);
    expect(await isThere("mine")).toBe(false);
  });

  it("takes a task of an older version for one of the chat that its window shows", async () => {
    const { erase } = await folderWith([{}]);
    openWindow("other");
    expect((await erase("other")).said).toContain("bg-1 (session other)");
    expect((await erase("mine")).said).toContain("bg-1 (session mine)");
  });

  it.each([
    ["the task has ended", { status: "done" as const }],
    ["it was given no messages", { carriedTurns: 0 }],
    ["it goes on with its own conversation", { continued: true as const }],
    ["it is older than every open window", { startedAt: "2020-01-01T00:00:00.000Z" }],
  ])("erases when %s", async (_, task) => {
    const { erase, isThere } = await folderWith([task]);
    openWindow();
    expect((await erase("mine")).code).toBe(0);
    expect(await isThere("mine")).toBe(false);
  });

  it("asks the program that runs the task, whatever windows are open", async () => {
    const { pid } = spawnSync(process.execPath, ["-e", "0"]);
    const killed = await folderWith([{ chat: "mine", window: { ...(await thisProcess()), pid } }]);
    openWindow("other"); // it is older than the task, and has nothing to do with it
    expect((await killed.erase("mine")).code).toBe(0);
    expect(await killed.isThere("mine")).toBe(false);
  });

  it("erases nothing while that program runs", async () => {
    const { erase, isThere } = await folderWith([{ chat: "mine", window: await thisProcess() }]);
    expect((await erase("mine")).said).toContain("bg-1 (session mine). Nothing was erased.");
    expect(await isThere("mine")).toBe(true);
  });

  it("says what it knows of a program that it cannot ask, and erases when that window was left", async () => {
    const elsewhere = { ...(await thisProcess()), host: "other", boot: "other", space: "other" };
    const { erase, isThere } = await folderWith([{ chat: "mine", window: elsewhere }]);
    const { said } = await erase("mine");
    expect(said).toContain(
      "1 background task may still work with the messages of a chat session on another machine or in another container: bg-1 (session mine). Nothing was erased.",
    );
    expect(said).toContain("open it once here and leave it: omega chat --resume mine. Then run");
    expect(said).not.toContain("open window");
    expect(await isThere("mine")).toBe(true);
    const left = await folderWith([{ chat: "mine", window: elsewhere, left: true }]);
    expect((await left.erase("mine")).code).toBe(0);
    expect(await left.isThere("mine")).toBe(false);
  });

  it("erases when no window is open any more", async () => {
    const { erase, isThere } = await folderWith([{ chat: "mine" }]);
    expect((await erase("mine")).code).toBe(0);
    expect(await isThere("mine")).toBe(false);
  });
});

/** `omega memory erase --user <id> --transcripts` and the user's scheduled tasks. */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore, withFileLock } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "../memory-command.js";
import type { ScheduledTask } from "./scheduler.js";
import { findUserScheduledTasks } from "./scheduled-task-erasure.js";
import { SchedulerService } from "./scheduler.js";
import {
  FileScheduledTaskStore,
  resolveScheduledTaskStorePath,
  userScheduledTaskStore,
} from "./scheduler-store.js";
let folder = "",
  file = "";
beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), "omega-erase-tasks-"));
  mkdirSync(path.join(folder, "elsewhere"));
  vi.spyOn(process, "cwd").mockReturnValue(folder);
  file = resolveScheduledTaskStorePath(folder);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(folder, { recursive: true, force: true });
});
const NOW = 1_000;
/** What a chat of `userId` that has just started works with. */
const chat = (userId: string | undefined, at = file) =>
  new SchedulerService({
    now: () => NOW,
    run: () => undefined,
    store: userScheduledTaskStore(new FileScheduledTaskStore(at), userId),
  });
const later = (prompt: string) =>
  ({ prompt, trigger: { kind: "once", at: NOW + 60_000 } }) as const;
const prompts = (at = file) =>
  (JSON.parse(readFileSync(at, "utf8")) as ScheduledTask[]).map((task) => task.prompt);
const memory = () => path.join(folder, ".omega", "chat-memory.json");
async function erase(...args: string[]) {
  let said = "";
  const io: MemoryCommandIo = {
    stdout: { write: (text: string) => ((said += text), true) },
    stdin: (async function* () {})(),
  };
  const code = await memoryCommand(
    [
      "erase",
      ...args,
      "--store",
      memory(),
      "--session-store",
      path.join(folder, ".omega", "chat-sessions.json"),
      "--receipt-dir",
      path.join(folder, "receipts"),
    ],
    io,
  );
  return { code, said, lines: said.trimEnd().split("\n") };
}
const seed = () => {
  chat("dana").add(later("tell me to feed my dog Biscuit"));
  chat("lee").add(later("tell me to water the Pepper plant"));
  chat(undefined).add(later("tell us to calibrate the Compass"));
};
describe("omega memory erase --user dana --transcripts", () => {
  it("erases the tasks of dana, and says so on the first pass", async () => {
    seed();
    await new FileMemoryStore(memory()).put({
      scope: "user",
      ownerId: "dana",
      content: "Dana likes tea",
      tags: [],
      importance: 0.5,
    });
    const { code, lines, said } = await erase("--user", "dana", "--transcripts", "--blocks");
    expect(code).toBe(0);
    expect(lines).toContain("  1 scheduled task erased");
    expect(lines.at(-1)).toBe("not erased here: nothing");
    expect(said).not.toContain("Biscuit");
    expect(prompts()).toEqual([
      "tell me to water the Pepper plant",
      "tell us to calibrate the Compass",
    ]);
    expect(
      chat("dana")
        .list()
        .map((task) => task.prompt),
    ).toEqual(["tell us to calibrate the Compass"]);
    expect(
      readdirSync(path.dirname(file)).filter((name) => name.includes("scheduled-tasks")),
    ).toEqual(["scheduled-tasks.json"]);
  });
  it("erases them also when nothing else of dana is there, and counts them in --json", async () => {
    seed();
    const { code, said } = await erase("--user", "dana", "--transcripts", "--json");
    expect(code).toBe(0);
    expect(JSON.parse(said)).toMatchObject({ scheduledTasksMatched: 1, scheduledTasksErased: 1 });
    expect(prompts()).not.toContain("tell me to feed my dog Biscuit");
  });
  it("--dry-run counts them and changes nothing", async () => {
    seed();
    const before = readFileSync(file, "utf8");
    const { lines } = await erase("--user", "dana", "--transcripts", "--dry-run");
    expect(lines).toContain("  1 scheduled task");
    expect(readFileSync(file, "utf8")).toBe(before);
  });
  it("finds the tasks beside a memory store in another folder", async () => {
    chat("dana", path.join(folder, "elsewhere", "scheduled-tasks.json")).add(later("feed Biscuit"));
    vi.mocked(process.cwd).mockReturnValue(path.join(folder, "elsewhere"));
    seed();
    const beside = path.join(folder, "elsewhere", "scheduled-tasks.json");
    const { lines } = await erase("--user", "dana", "--transcripts");
    expect(lines).toContain("  1 scheduled task erased");
    expect(prompts()).not.toContain("tell me to feed my dog Biscuit");
    expect(prompts(beside)).toEqual(["feed Biscuit"]); // neither this folder's .omega nor beside the store
  });
  it("--sessions beside --user does not narrow them, and without --transcripts they stay", async () => {
    seed();
    const before = readFileSync(file, "utf8");
    await new FileMemoryStore(memory()).put({
      scope: "session",
      sessionId: "s1",
      ownerId: "dana",
      content: "Dana likes tea",
      tags: [],
      importance: 0.5,
    });
    expect((await erase("--user", "dana")).said).not.toContain("scheduled task");
    expect(readFileSync(file, "utf8")).toBe(before);
    expect((await erase("--user", "dana", "--sessions", "s1", "--transcripts")).lines).toContain(
      "  1 scheduled task erased",
    );
    expect(prompts()).not.toContain("tell me to feed my dog Biscuit");
  });
  it("erases nothing at all when the file of tasks cannot be read", async () => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, '[{"userId":"dana"');
    const store = new FileMemoryStore(memory());
    await store.put({
      scope: "user",
      ownerId: "dana",
      content: "Dana likes tea",
      tags: [],
      importance: 0.5,
    });
    const { code, said } = await erase("--user", "dana", "--transcripts", "--json");
    expect(code).toBe(1);
    expect(said).toContain("MEMORY_ERASE_SCHEDULED_TASKS");
    expect(said).toContain("Nothing was erased.");
    expect((await new FileMemoryStore(memory()).list()).length).toBe(1);
    expect(readFileSync(file, "utf8")).toBe('[{"userId":"dana"');
  });
  it("says when a file of tasks cannot be changed, and exits with 3", async () => {
    seed();
    await new FileMemoryStore(memory()).put({
      scope: "user",
      ownerId: "dana",
      content: "Dana likes tea",
      tags: [],
      importance: 0.5,
    });
    vi.spyOn(FileScheduledTaskStore.prototype, "change").mockImplementation(() => {
      throw Object.assign(new Error("read only"), { code: "EROFS" });
    });
    const { code, lines } = await erase("--user", "dana", "--transcripts", "--blocks");
    expect(code).toBe(3);
    expect(
      lines.some(
        (line) =>
          line.startsWith("  the scheduled tasks in ") &&
          line.endsWith("could not be erased (EROFS)"),
      ),
    ).toBe(true);
    expect(lines.at(-1)).toMatch(/^not erased here: scheduled tasks \(docs: /u);
  });
  it("erases a task that was added after the count", async () => {
    seed();
    const found = findUserScheduledTasks("dana", {
      memoryStorePath: memory(),
      workspaceRoot: folder,
    });
    chat("dana").add(later("walk Biscuit"));
    chat("lee").add(later("buy Pepper seeds"));
    expect(found.erase()).toEqual({ count: 2, failed: [] });
    expect(prompts()).toEqual([
      "tell me to water the Pepper plant",
      "tell us to calibrate the Compass",
      "buy Pepper seeds",
    ]);
  });
  it("counts the tasks of the folder that stay when a project is erased without a user", async () => {
    seed();
    await new FileMemoryStore(memory()).put({
      scope: "workspace",
      workspaceId: "w",
      content: "We ship on Tuesdays",
      tags: [],
      importance: 0.5,
    });
    const { code, lines } = await erase("--workspace-id", "w", "--transcripts", "--blocks");
    expect(code).toBe(0);
    expect(lines.at(-1)).toMatch(/^not erased here: 3 scheduled tasks of this folder \(docs: /u);
    expect(prompts()).toHaveLength(3);
  });
  it("a chat that was open does not write the erased task back, and keeps what it adds afterwards", async () => {
    seed();
    const open = chat("dana");
    await erase("--user", "dana", "--transcripts");
    open.add(later("a new one"));
    expect(prompts()).toEqual([
      "tell me to water the Pepper plant",
      "tell us to calibrate the Compass",
      "a new one",
    ]);
  });
});
it("tasks are changed under a lock of their file, and a chat that cannot get it saves with its next change", async () => {
  seed();
  const open = chat("dana");
  await withFileLock(`${file}.lock`, async () => {
    expect(() => new FileScheduledTaskStore(file).change((held) => held)).toThrow(
      "waiting for the lock",
    );
  });
  // Held anew: this test holds the lock in its own process, where the wait above kept it from showing that it is in use.
  await withFileLock(`${file}.lock`, async () => {
    open.add(later("a new one"));
    expect(open.list().map((task) => task.prompt)).toContain("a new one");
    expect(prompts()).toHaveLength(3);
  });
  open.add(later("the next one"));
  expect(prompts().slice(-2)).toEqual(["a new one", "the next one"]);
}, 20_000);
it("a chat writes its tasks again when the file is gone or was moved aside as broken", () => {
  const open = chat("dana");
  open.add(later("one"));
  rmSync(file);
  open.add(later("two"));
  expect(prompts()).toEqual(["one", "two"]);
  writeFileSync(file, "{ broken");
  open.add(later("three"));
  expect(prompts()).toEqual(["one", "two", "three"]);
});

describe("two chats that are open at the same time", () => {
  it.each([
    ["without --user", undefined, undefined],
    ["of one user", "dana", "dana"],
    ["of two users", "dana", "lee"],
    ["of a user and of nobody", "dana", undefined],
  ])("keep the tasks the other one adds: %s", (_, first, second) => {
    chat(undefined).add(later("there before"));
    const a = chat(first),
      b = chat(second);
    a.add(later("task of A"));
    b.add(later("task of B"));
    a.add(later("second task of A"));
    expect(prompts().sort()).toEqual([
      "second task of A",
      "task of A",
      "task of B",
      "there before",
    ]);
  });

  it("a cancel in one keeps the task the other one added", () => {
    const old = chat(undefined).add(later("there before"));
    const a = chat(undefined),
      b = chat(undefined);
    b.add(later("task of B"));
    expect(a.cancel(old.id)).toBe(true);
    expect(
      chat(undefined)
        .list()
        .map((task) => [task.prompt, task.status])
        .sort(),
    ).toEqual([
      ["task of B", "pending"],
      ["there before", "cancelled"],
    ]);
  });
});

describe("whose a task is", () => {
  const owners = () =>
    (JSON.parse(readFileSync(file, "utf8")) as ScheduledTask[]).map((task) => [
      task.prompt,
      task.userId,
    ]);

  it("stays the user's when the chat that made it saves again, so an erase finds it", async () => {
    const open = chat("dana");
    const first = open.add(later("feed Biscuit"));
    open.add(later("walk Biscuit"));
    open.cancel(first.id);
    expect(owners()).toEqual([
      ["feed Biscuit", "dana"],
      ["walk Biscuit", "dana"],
    ]);
    expect(chat("lee").list()).toEqual([]);
    expect(chat(undefined).list()).toEqual([]);
    const { lines } = await erase("--user", "dana", "--transcripts");
    expect(lines).toContain("  2 scheduled tasks erased");
    expect(chat("dana").list()).toEqual([]);
  });

  it("stays the user's after the task has run, so an erase finds it", async () => {
    let now = NOW;
    const ran: string[] = [];
    const open = new SchedulerService({
      now: () => now,
      run: (task) => void ran.push(task.prompt),
      store: userScheduledTaskStore(new FileScheduledTaskStore(file), "dana"),
    });
    open.add({
      prompt: "feed Biscuit",
      trigger: { kind: "every", intervalMs: 3_000, nextAt: NOW + 3_000 },
    });
    now += 3_000;
    open.tick();
    expect(ran).toEqual(["feed Biscuit"]);
    expect(owners()).toEqual([["feed Biscuit", "dana"]]);
    expect(chat("lee").list()).toEqual([]);
    const { lines } = await erase("--user", "dana", "--transcripts");
    expect(lines).toContain("  1 scheduled task erased");
    expect(chat("dana").list()).toEqual([]);
  });

  it("stays nobody's when a user's chat saves it, also after the file is gone", () => {
    chat(undefined).add(later("calibrate the Compass"));
    const open = chat("dana");
    open.add(later("feed Biscuit"));
    expect(owners()).toEqual([
      ["calibrate the Compass", undefined],
      ["feed Biscuit", "dana"],
    ]);
    rmSync(file);
    open.add(later("walk Biscuit"));
    expect(owners()).toEqual([
      ["calibrate the Compass", undefined],
      ["feed Biscuit", "dana"],
      ["walk Biscuit", "dana"],
    ]);
  });
});

it("a task whose write failed is written with the next save", () => {
  const open = chat("dana");
  open.add(later("one"));
  vi.spyOn(FileScheduledTaskStore.prototype, "update").mockImplementationOnce(() => undefined);
  open.add(later("two"));
  expect(prompts()).toEqual(["one"]);
  open.add(later("three"));
  expect(prompts()).toEqual(["one", "two", "three"]);
});

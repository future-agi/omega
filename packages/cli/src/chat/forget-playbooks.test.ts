// `/forget` takes a task that carries a forgotten fact, and with it the playbook that names no user and is made of the task. Another
// user's task can hide that playbook from the chat, so the chat counts it and does not show its words. Temp files, made-up words.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/core";
import {
  distillProceduralPlaybook,
  recordActionEpisode,
  saveProceduralPlaybook,
  type ActionEpisode,
} from "@omega/memory";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isPlaybook } from "../playbooks-of-users.js";
import { withChatUserMemory } from "./chat-user-memory.js";
import {
  FORGET_PLAYBOOK_WORDS,
  forgetUserFactsReport,
  planForgetTargets,
  rememberVerifiedUserFact,
  restoreForgottenRecords,
} from "./memory-operator.js";
import { createMemoryTransparencySlashCommand } from "./memory-transparency-surface.js";
import type { ChatCommandIo } from "./types.js";

let root = "";
let file = "";
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-forget-playbooks-"));
  file = path.join(root, "memory.json");
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const PROJECT = { projectId: "shop", sessionId: "s-1", agentId: "omega-chat" };
type Person = string | undefined;
/** What a value says. The ids in it are random, and four digits can stand in one by chance. */
const wordsOf = (value: unknown) => JSON.stringify(value).replace(/mem_[0-9a-f-]{36}/gu, "");
const scopeOf = (userId: Person) => ({ ...PROJECT, ...(userId !== undefined ? { userId } : {}) });
/** The memory as the chat of this person has it. */
const memoryOf = (userId: Person) => withChatUserMemory(new FileMemoryStore(file), userId);
type Tenant = Parameters<typeof recordActionEpisode>[1];
const place = (ownerId: Person) =>
  ({
    ...{ scope: "workspace", workspaceId: "shop", agentId: "omega-chat", strict: false },
    ...(ownerId !== undefined ? { ownerId } : {}),
  }) as Tenant;

async function task(goal: string, ownerId: Person): Promise<ActionEpisode> {
  const what = { goal, actions: [{ tool: "shell", status: "ok" } as const], outcome: "success" };
  return (await recordActionEpisode(new FileMemoryStore(file), place(ownerId), what as never))
    .episode;
}
async function playbook(...tasks: readonly ActionEpisode[]): Promise<string> {
  const before = new Set((await new FileMemoryStore(file).list()).map(({ id }) => id));
  await saveProceduralPlaybook(
    new FileMemoryStore(file),
    place(undefined),
    distillProceduralPlaybook(tasks)!,
  );
  return (await new FileMemoryStore(file).list()).find(({ id }) => !before.has(id))!.id;
}

const MINE = "Tidy the red locker with code 4417";
const THEIRS = "Tidy the green locker with code 9902";
/** The one who forgets has a fact and a task that carries it; one playbook is made of that task and of the other person's. */
async function lockers(me: Person, other: Person): Promise<{ task: ActionEpisode; made: string }> {
  await rememberVerifiedUserFact(memoryOf(me), MINE, scopeOf(me), "test");
  const [mine, theirs] = [await task(MINE, me), await task(THEIRS, other)];
  return { task: mine, made: await playbook(mine, theirs) };
}
/** Everything a chat of this person can read. */
const read = async (userId: Person): Promise<string> =>
  (await memoryOf(userId).list()).map(({ content }) => content).join("\n");
const ids = async (): Promise<string[]> =>
  (await new FileMemoryStore(file).list()).map(({ id }) => id);

const PEOPLE: [string, Person, Person][] = [
  ["a user, beside another user's task", "dana", "lee"],
  ["a user, beside a task of nobody", "dana", undefined],
  ["a chat without a user, beside a user's task", undefined, "dana"],
];

describe.each(PEOPLE)("/forget of %s", (_who, me, other) => {
  it("takes the playbook before the task, and the other person's chat is given nothing of it", async () => {
    const { task: mine, made } = await lockers(me, other);
    const real = FileMemoryStore.prototype.delete;
    const asked: string[] = [];
    vi.spyOn(FileMemoryStore.prototype, "delete").mockImplementation(async function (
      this: FileMemoryStore,
      ...args
    ) {
      asked.push(args[0]);
      return await real.apply(this, args);
    });
    const report = await forgetUserFactsReport(memoryOf(me), "red locker", scopeOf(me));
    expect(report.failed).toEqual([]);
    expect(report.erased).toHaveLength(3);
    // The fact goes while the task still has its words, so its own receipt can say so. The others are verified.
    const others = report.erased.filter(({ content }) => content !== MINE);
    expect(others.map(({ verified }) => verified)).toEqual([true, true]);
    expect(asked.indexOf(made)).toBeGreaterThanOrEqual(0);
    expect(asked.indexOf(made)).toBeLessThan(asked.indexOf(mine.recordId!));
    for (const reader of [me, other]) expect(await read(reader)).not.toContain("4417");
    expect(await read(other)).toContain("9902");
  });

  it("counts it in the preview and in the answer, and shows its words only when the chat may read them", async () => {
    await lockers(me, other);
    const mayRead = (await read(me)).includes("Playbook");
    const plan = await planForgetTargets(memoryOf(me), "red locker", scopeOf(me));
    const report = await forgetUserFactsReport(memoryOf(me), "red locker", scopeOf(me));
    expect(plan.all).toHaveLength(3);
    for (const shown of [plan.all, report.erased]) {
      expect(shown.some(({ content }) => content === FORGET_PLAYBOOK_WORDS)).toBe(!mayRead);
    }
    if (!mayRead)
      expect(JSON.stringify([plan.all.map(({ content }) => content), report.erased])).not.toContain(
        "9902",
      );
  });

  it("keeps the task when the playbook cannot be erased, and says so", async () => {
    const { task: mine, made } = await lockers(me, other);
    const real = FileMemoryStore.prototype.delete;
    vi.spyOn(FileMemoryStore.prototype, "delete").mockImplementation(async function (
      this: FileMemoryStore,
      ...args
    ) {
      if (args[0] === made) throw new Error("the file is locked");
      return await real.apply(this, args);
    });
    const report = await forgetUserFactsReport(memoryOf(me), "red locker", scopeOf(me));
    // A playbook that the chat may read is one of its own matches, so it is reported too.
    expect(report.failed).toContainEqual(
      expect.objectContaining({ id: mine.recordId, reason: "the file is locked" }),
    );
    expect(report.erased.map(({ content }) => content)).toEqual([MINE]);
    expect(await ids()).toEqual(expect.arrayContaining([made, mine.recordId]));
  });

  it("is undone: the task comes back first, then the playbook, and it is as hidden as before", async () => {
    await lockers(me, other);
    const before = { me: await read(me), other: await read(other) };
    const { snapshots } = await forgetUserFactsReport(memoryOf(me), "red locker", scopeOf(me));
    const put = vi.spyOn(FileMemoryStore.prototype, "put");
    const { restored, failed } = await restoreForgottenRecords(
      memoryOf(me),
      snapshots!,
      scopeOf(me),
    );
    expect(failed).toEqual([]);
    expect(restored).toHaveLength(3);
    expect(JSON.stringify(put.mock.calls.at(-1)![0])).toContain("playbook");
    const sorted = (text: string): string[] => text.split("\n").sort();
    expect(sorted(await read(me))).toEqual(sorted(before.me));
    expect(sorted(await read(other))).toEqual(sorted(before.other));
    if (!before.me.includes("Playbook")) expect(wordsOf(restored)).not.toContain("9902");
  });

  it("is not undone for the playbook when its task cannot be put back", async () => {
    await lockers(me, other);
    const { snapshots } = await forgetUserFactsReport(memoryOf(me), "red locker", scopeOf(me));
    const real = FileMemoryStore.prototype.put;
    vi.spyOn(FileMemoryStore.prototype, "put").mockImplementation(async function (
      this: FileMemoryStore,
      ...args
    ) {
      if (JSON.stringify(args[0]).includes("omega:action-episode"))
        throw new Error("the disk is full");
      return await real.apply(this, args);
    });
    const { restored, failed } = await restoreForgottenRecords(
      memoryOf(me),
      snapshots!,
      scopeOf(me),
    );
    expect(restored).toHaveLength(1);
    expect(failed).toHaveLength(2);
    expect((await new FileMemoryStore(file).list()).some(isPlaybook)).toBe(false);
  });

  it("does not bring back what the other person erased in the meantime", async () => {
    await lockers(me, other);
    const { snapshots } = await forgetUserFactsReport(memoryOf(me), "red locker", scopeOf(me));
    const store = new FileMemoryStore(file);
    for (const { id, content } of await store.list())
      if (content.includes("9902")) await store.delete(id, { redactContent: true });
    const undone = await restoreForgottenRecords(memoryOf(me), snapshots!, scopeOf(me));
    expect(undone.restored).toHaveLength(2);
    expect(undone.failed).toEqual([expect.objectContaining({ content: FORGET_PLAYBOOK_WORDS })]);
    expect(wordsOf(undone)).not.toContain("9902");
    for (const reader of [me, other, "eve"]) expect(await read(reader)).not.toContain("9902");
  });

  it("does not bring back what the other person erases while the undo runs", async () => {
    await lockers(me, other);
    const { snapshots } = await forgetUserFactsReport(memoryOf(me), "red locker", scopeOf(me));
    const real = FileMemoryStore.prototype.put;
    vi.spyOn(FileMemoryStore.prototype, "put").mockImplementation(async function (
      this: FileMemoryStore,
      ...args
    ) {
      if (JSON.stringify(args[0]).includes("omega:procedural-playbook")) {
        const theirs = (await this.list()).find(({ content }) => content.includes("9902"))!;
        await new FileMemoryStore(file).delete(theirs.id, { redactContent: true });
      }
      return await real.apply(this, args);
    });
    const undone = await restoreForgottenRecords(memoryOf(me), snapshots!, scopeOf(me));
    expect(undone.failed).toHaveLength(1);
    expect(wordsOf(undone)).not.toContain("9902");
    expect(wordsOf(await new FileMemoryStore(file).list())).not.toContain("9902");
  });

  it.each(["stays because of an error", "is erased by another window"])(
    "shows no words of the other person when the task %s",
    async (what) => {
      const { task: mine } = await lockers(me, other);
      const mayRead = (await read(me)).includes("Playbook");
      const real = FileMemoryStore.prototype.delete;
      const spy = vi.spyOn(FileMemoryStore.prototype, "delete").mockImplementation(async function (
        this: FileMemoryStore,
        ...args
      ) {
        if (args[0] !== mine.recordId) return await real.apply(this, args);
        if (what.startsWith("stays")) throw new Error("the file is locked");
        await real.call(new FileMemoryStore(file), args[0], { redactContent: true });
        return false;
      });
      const { snapshots } = await forgetUserFactsReport(memoryOf(me), "red locker", scopeOf(me));
      spy.mockRestore();
      const { restored, failed } = await restoreForgottenRecords(
        memoryOf(me),
        snapshots!,
        scopeOf(me),
      );
      if (!mayRead) expect(wordsOf([restored, failed])).not.toContain("9902");
      expect((await new FileMemoryStore(file).list()).some(isPlaybook)).toBe(
        what.startsWith("stays"),
      );
      if (what.startsWith("stays")) expect((await read(me)).includes("Playbook")).toBe(mayRead);
    },
  );
});

it("says it in the chat: the preview, the answer and the undo count the playbook without another user's words", async () => {
  await lockers("dana", "lee");
  let text = "";
  const io = {
    stdout: { write: (chunk: string) => ((text += chunk), true) },
  } as unknown as ChatCommandIo;
  const command = createMemoryTransparencySlashCommand({
    io,
    json: false,
    memory: memoryOf("dana"),
    ...PROJECT,
    userId: "dana",
  });
  const type = async (line: string): Promise<string> => {
    text = "";
    await command.run(line, undefined as never);
    return text;
  };
  const preview = await type("/forget red locker");
  expect(preview).toContain("3 matches");
  expect(preview).toContain(FORGET_PLAYBOOK_WORDS);
  const answer = await type("/forget confirm");
  expect(answer).toContain(FORGET_PLAYBOOK_WORDS);
  const undone = await type("/forget undo");
  expect(undone).toContain("Restored 3 forgotten facts");
  for (const shown of [preview, answer, undone]) expect(shown).not.toContain("9902");
  expect(await type("/forget undo")).toContain("Nothing to undo");
  await type("/forget red locker --yes");
  const store = new FileMemoryStore(file);
  for (const { id, ownerId } of await store.list()) if (ownerId === "lee") await store.delete(id);
  const half = await type("/forget undo");
  expect(half).toContain("Restored 2 forgotten facts");
  expect(half).toContain(
    `Not put back: ${FORGET_PLAYBOOK_WORDS}. Why: a task it was made of is not stored any more`,
  );
  expect(half).not.toContain("9902");
  const once = (await store.list()).length;
  await type("/forget undo");
  expect(await store.list()).toHaveLength(once);
});

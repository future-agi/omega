// The model's `forget` tool takes a task with the playbook that names no user and is made of it, as `/forget` does, also when another
// user's task hides the playbook from the chat. Its answer gives the number and no words. Temp files, made-up words, no model.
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
import { createChatMemoryTools } from "./memory-tools.js";

let root = "";
let file = "";
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-forget-tool-playbooks-"));
  file = path.join(root, "memory.json");
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

type Person = string | undefined;
type Tenant = Parameters<typeof recordActionEpisode>[1];
const place = (ownerId: Person) =>
  ({
    ...{ scope: "workspace", workspaceId: "shop", agentId: "omega-chat", strict: false },
    ...(ownerId !== undefined ? { ownerId } : {}),
  }) as Tenant;
const MINE = "Tidy the red locker with code 4417";

async function task(goal: string, ownerId: Person): Promise<ActionEpisode> {
  const what = { goal, actions: [{ tool: "shell", status: "ok" }], outcome: "success" };
  return (await recordActionEpisode(new FileMemoryStore(file), place(ownerId), what as never))
    .episode;
}
/** A task of each, and one playbook that is made of both. */
async function lockers(me: Person, other: Person): Promise<{ mine: string; made: string }> {
  const [mine, theirs] = [
    await task(MINE, me),
    await task("Tidy the green locker with code 9902", other),
  ];
  const playbook = distillProceduralPlaybook([mine, theirs])!;
  await saveProceduralPlaybook(new FileMemoryStore(file), place(undefined), playbook);
  return { mine: mine.recordId!, made: (await stored()).find(isPlaybook)!.id };
}
const stored = async () => await new FileMemoryStore(file).list();

async function forget(me: Person, query: string): Promise<Record<string, unknown>> {
  const tools = createChatMemoryTools({
    ...{ memory: withChatUserMemory(new FileMemoryStore(file), me), workspaceId: "shop" },
    ...{ agentId: "omega-chat", getSessionId: () => "s-1" },
    ...(me !== undefined ? { userId: me } : {}),
  });
  const tool = tools.find(({ name }) => name === "forget")!;
  return (await tool.execute({ query } as never, {} as never)) as Record<string, unknown>;
}

describe.each<[string, Person, Person]>([
  ["a user, beside another user's task", "dana", "lee"],
  ["a chat without a user, beside a user's task", undefined, "dana"],
])("the forget tool in the chat of %s", (_who, me, other) => {
  it("takes the playbook before the task, and says how many without their words", async () => {
    const { mine, made } = await lockers(me, other);
    const real = FileMemoryStore.prototype.delete;
    const asked: string[] = [];
    vi.spyOn(FileMemoryStore.prototype, "delete").mockImplementation(async function (
      this: FileMemoryStore,
      ...args
    ) {
      asked.push(args[0]);
      return await real.apply(this, args);
    });
    const answer = await forget(me, MINE);
    expect(answer).toMatchObject({ ok: true, playbooksErased: 1 });
    expect(asked.indexOf(made)).toBeGreaterThanOrEqual(0);
    expect(asked.indexOf(made)).toBeLessThan(asked.indexOf(mine));
    expect(JSON.stringify(answer)).not.toContain("9902");
    const left = (await stored()).map(({ content }) => content).join("\n");
    expect(left).not.toContain("4417");
    expect(left).toContain("9902");
  });

  it("keeps the task and says so when the playbook cannot be erased", async () => {
    const { mine, made } = await lockers(me, other);
    const real = FileMemoryStore.prototype.delete;
    vi.spyOn(FileMemoryStore.prototype, "delete").mockImplementation(async function (
      this: FileMemoryStore,
      ...args
    ) {
      if (args[0] === made) throw new Error("the file is locked");
      return await real.apply(this, args);
    });
    const answer = await forget(me, MINE);
    expect(answer).toMatchObject({ ok: false });
    expect(answer["failed"]).toContainEqual({ id: mine, reason: "the file is locked" });
    expect((await stored()).map(({ id }) => id)).toEqual(expect.arrayContaining([mine, made]));
  });
});

it("takes a playbook that the search finds itself, together with its task, and reports no failure", async () => {
  const mine = await task(MINE, "dana");
  await saveProceduralPlaybook(
    new FileMemoryStore(file),
    place(undefined),
    distillProceduralPlaybook([mine])!,
  );
  expect(await forget("dana", MINE)).toMatchObject({ ok: true });
  expect(await stored()).toEqual([]);
});

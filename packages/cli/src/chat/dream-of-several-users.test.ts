/** `/dream` in a chat, over a memory file that several users of the project share: a chat undoes only dreams about memories it may use, and prints only their texts. */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DreamingEngine, FileMemoryStore, type DreamReceipt, type MemoryRecord } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { memoryDreamCommand } from "../memory-dream-command.js";
import { withChatUserMemory } from "./chat-user-memory.js";
import { ANOTHER_USERS_TEXT, UNKNOWN_USERS_TEXT } from "./dream-receipt-texts.js";
import { createDreamSlashCommand } from "./dream-slash-command.js";
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
/** A user, and a word that only this user's memories hold. */
const WORDS = [
  ["dana", "Biscuit"],
  ["lee", "Pepper"],
  [undefined, "Compass"],
] as const;
const open = (file: string) => new FileMemoryStore(file);
async function shared(owners: readonly (string | undefined)[] = ["dana", "lee", undefined]) {
  const folder = mkdtempSync(path.join(tmpdir(), "omega-dream-users-"));
  folders.push(folder);
  const file = path.join(folder, "memory.json");
  const store = open(file);
  for (const [ownerId, word] of WORDS) {
    if (!owners.includes(ownerId)) continue;
    const put = (
      kind: NonNullable<MemoryRecord["kind"]>,
      content: string,
      tags: string[],
      sessionId?: string,
    ) =>
      store.put({
        scope: "workspace",
        workspaceId: "w",
        ...(ownerId !== undefined ? { ownerId } : {}),
        kind,
        content,
        tags,
        ...(sessionId !== undefined ? { sessionId } : {}),
        importance: 0.5,
      });
    for (const day of ["Monday", "Tuesday", "Friday"])
      await put(
        "episodic",
        `${word}: the api deploy on ${day} went west after review`,
        ["deploy", "api", word],
        `${day}-${word}`,
      );
    for (let copy = 0; copy < 2; copy += 1)
      await put("semantic", `${word} ships on Tuesdays`, ["ship"]);
  }
  return file;
}
const records = async (file: string) => open(file).list(undefined, { allTenants: true });
const texts = async (file: string) =>
  (await records(file)).map((record) => JSON.stringify(record)).sort();
const notes = (file: string) =>
  readdirSync(path.dirname(file), { recursive: true })
    .map(String)
    .filter((name) => /\.open/u.test(name));
type Writes = Record<"flush" | "load", (...given: unknown[]) => Promise<unknown>>;
/** A dream outside any chat, whose process ends once it has merged and removed memories of both users. */
async function stoppedDream(file: string): Promise<void> {
  const store = open(file);
  const inside = store as unknown as Writes;
  const flush = inside.flush.bind(store);
  inside.flush = async (...given) => {
    const done = await flush(...given);
    const now = await records(file);
    const reached = (["dana", "lee"] as const).every((owner) => {
      const own = now.filter((record) => record.ownerId === owner);
      return (
        own.some((record) => record.metadata?.["dreamId"] !== undefined) &&
        own.filter((record) => record.content.includes("ships")).length === 1
      );
    });
    if (reached) {
      inside.flush = inside.load = () => Promise.reject(new Error("the process is gone"));
      throw new Error("the process is gone");
    }
    return done;
  };
  await expect(new DreamingEngine({ store }).runDreamCycle()).rejects.toThrow(
    "the process is gone",
  );
}
/** Where in `value` the text `word` is. */
function placesOf(word: string, value: unknown, at = ""): string[] {
  if (typeof value === "string") return value.includes(word) ? [at] : [];
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, inner]) => placesOf(word, inner, `${at}/${key}`));
}
/** `/dream` as a chat of `userId` has it, on `store`. */
function chat(store: FileMemoryStore, userId: string | undefined) {
  let said = "";
  const command = createDreamSlashCommand({
    memory: withChatUserMemory(store, userId),
    ...(userId !== undefined ? { userId } : {}),
    json: false,
    io: { stdout: { write: (text: string | Uint8Array) => ((said += String(text)), true) } },
  });
  return async (line: string): Promise<string> => {
    said = "";
    await command.run(line, {} as never);
    return said;
  };
}
const USERS = [
  ["without a user", undefined],
  ["of lee", "lee"],
  ["of dana", "dana"],
] as const;
/** `omega memory dream rollback`, which is not a chat of any user. */
async function rollbackOutside(file: string, id: string): Promise<string> {
  let said = "";
  await memoryDreamCommand(["rollback", id, "--store", file], {
    stdout: { write: (text: string | Uint8Array) => ((said += String(text)), true) },
  });
  return said;
}
describe.each(USERS)("in a chat %s", (_name, userId) => {
  it("a stopped dream over the memories of two users is not undone; outside the chat it is, for both, and can be tried again until it is", async () => {
    const file = await shared();
    const before = await texts(file);
    await stoppedDream(file);
    const stopped = await texts(file);
    expect(stopped).not.toEqual(before);
    const id = /(dream_[\w-]+) \[interrupted\]/u.exec(
      await chat(open(file), userId)("/dream history"),
    )![1]!;
    expect(await chat(open(file), userId)("/dream status")).toContain("1 cycle(s)");
    const noted = notes(file);
    expect(noted).not.toEqual([]);
    const refused = await chat(open(file), userId)(`/dream rollback ${id}`);
    expect(refused).toContain(
      "changed memories of another user, so it is not undone from this chat",
    );
    expect(refused).toContain(`omega memory dream rollback ${id} --store ${JSON.stringify(file)}`);
    expect(
      JSON.parse(await chat(open(file), userId)(`/dream rollback ${id} --json`)),
    ).toMatchObject({
      commandError: { token: "/dream", reason: "another-user" },
    });
    expect(await texts(file)).toEqual(stopped);
    expect(notes(file)).toEqual(noted);
    // The disk is full: nothing is back yet, so what the dream noted stays and the dream is still listed.
    const full = open(file);
    (full as unknown as Writes).flush = () => Promise.reject(new Error("the disk is full"));
    await expect(new DreamingEngine({ store: full }).rollbackDreamCycle(id)).rejects.toThrow(
      "the disk is full",
    );
    expect(notes(file)).not.toEqual([]);
    expect(await chat(open(file), userId)("/dream history")).toContain(`${id} [interrupted]`);
    const back = await rollbackOutside(file, id);
    expect(await texts(file)).toEqual(before);
    expect(back).toMatch(/Byte-exact: +yes/u);
    expect(back).not.toContain("Left as they are");
    expect(notes(file)).toEqual([]);
  });
  it("a finished dream over the memories of two users is not undone; outside the chat it is, for both", async () => {
    const file = await shared();
    const before = await texts(file);
    const { dreamId } = await new DreamingEngine({ store: open(file) }).runDreamCycle();
    const after = await texts(file);
    expect(await chat(open(file), userId)(`/dream rollback ${dreamId}`)).toContain(
      "not undone from this chat",
    );
    expect(await texts(file)).toEqual(after);
    expect(await rollbackOutside(file, dreamId)).toMatch(/Byte-exact: +yes/u);
    expect(await texts(file)).toEqual(before);
  });
  it("its own dream is undone, and what the others wrote since stays", async () => {
    const file = await shared();
    const before = await texts(file);
    const { dreamId } = JSON.parse(await chat(open(file), userId)("/dream --json")) as {
      readonly dreamId: string;
    };
    expect(await texts(file)).not.toEqual(before);
    if (userId !== undefined) {
      for (const other of [undefined, userId === "dana" ? "lee" : "dana"]) {
        expect(await chat(open(file), other)(`/dream rollback ${dreamId}`)).toContain(
          "not undone from this chat",
        );
      }
    }
    const since = await open(file).put({
      scope: "workspace",
      workspaceId: "w",
      ownerId: "mia",
      kind: "semantic",
      content: "Mia likes tea",
      tags: [],
      importance: 0.5,
    });
    const back = await chat(open(file), userId)(`/dream rollback ${dreamId}`);
    expect(back).toContain(`Rolled back dream ${dreamId}`);
    expect(back).not.toContain("Left as they are");
    const now = await records(file);
    expect(now.find((record) => record.id === since.id)?.content).toBe("Mia likes tea");
    expect(
      now
        .filter((record) => record.id !== since.id)
        .map((record) => JSON.stringify(record))
        .sort(),
    ).toEqual(before);
  });
  it("a dream reads and changes only what this chat may use", async () => {
    const file = await shared();
    const others = async () =>
      (await records(file)).filter(
        (record) => record.ownerId !== undefined && record.ownerId !== userId,
      );
    const before = await others();
    const said = await chat(open(file), userId)("/dream --json");
    expect(JSON.parse(said)).toMatchObject({ status: "applied" });
    for (const [owner, word] of WORDS)
      if (owner !== undefined && owner !== userId) expect(said).not.toContain(word);
    expect(await others()).toEqual(before);
  });
  it("--json keeps every field and says which texts belong to somebody else", async () => {
    const file = await shared();
    const receipt = await new DreamingEngine({ store: open(file) }).runDreamCycle();
    const history = JSON.parse(await chat(open(file), userId)("/dream history --json")) as {
      readonly items: readonly DreamReceipt[];
    };
    const status = JSON.parse(await chat(open(file), userId)("/dream status --json")) as {
      readonly lastReceipt: DreamReceipt;
    };
    const owners = new Map(
      [...receipt.undo!.priorRecords, ...(await records(file))].map((record) => [
        record.id,
        record.ownerId,
      ]),
    );
    for (const shown of [history.items[0]!, status.lastReceipt]) {
      const { undo: _undo, ...whole } = receipt;
      expect(Object.keys(shown).sort()).toEqual(
        Object.keys(JSON.parse(JSON.stringify(whole)) as object).sort(),
      );
      expect(shown.metrics).toEqual(receipt.metrics);
      for (const [owner, word] of WORDS) {
        const mine = owner === undefined || owner === userId;
        if (mine) expect(placesOf(word, shown)).not.toEqual([]);
        else expect(placesOf(word, shown)).toEqual([]);
        const at = receipt.abstractions.findIndex(
          (made) => owners.get(made.summaryRecordId) === owner,
        );
        expect(shown.abstractions[at]!.summaryRecordId).toBe(
          receipt.abstractions[at]!.summaryRecordId,
        );
        expect(shown.abstractions[at]!.content).toBe(
          mine ? receipt.abstractions[at]!.content : ANOTHER_USERS_TEXT,
        );
      }
      receipt.diff.forEach((entry, at) => {
        const owner = owners.get(entry.recordId);
        expect(shown.diff[at]).toEqual(
          owner === undefined || owner === userId
            ? JSON.parse(JSON.stringify(entry))
            : { ...(JSON.parse(JSON.stringify(entry)) as object), summary: ANOTHER_USERS_TEXT },
        );
      });
    }
  });
});
it("a text whose memories are all gone is not shown while the store names other users", async () => {
  const file = await shared();
  const { dreamId, abstractions } = await new DreamingEngine({ store: open(file) }).runDreamCycle();
  const store = open(file);
  const all = await records(file);
  for (const record of all) if (record.ownerId === "dana") await store.delete(record.id);
  // Two more dreams, and the first one has no undo any more that could say whose the memories were.
  for (let more = 0; more < 2; more += 1) await new DreamingEngine({ store }).runDreamCycle();
  const said = await chat(open(file), undefined)("/dream history --json");
  expect(said).not.toContain("Biscuit");
  const { items } = JSON.parse(said) as { readonly items: readonly DreamReceipt[] };
  const first = items.find((item) => item.dreamId === dreamId)!;
  const at = abstractions.findIndex((made) => made.content.includes("Biscuit"));
  expect(first.abstractions[at]!.content).toBe(UNKNOWN_USERS_TEXT);
});
it("in a store that names no user, /dream history --json prints what it always did", async () => {
  const file = await shared([undefined]);
  await new DreamingEngine({ store: open(file) }).runDreamCycle();
  const items = await new DreamingEngine({ store: open(file) }).history({
    limit: 10,
    includeUndo: false,
  });
  expect(JSON.parse(await chat(open(file), undefined)("/dream history --json"))).toEqual(
    JSON.parse(JSON.stringify({ items, total: items.length })),
  );
});

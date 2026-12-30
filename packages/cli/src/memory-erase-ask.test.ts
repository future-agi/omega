/**
 * The selectors of `omega memory erase` add up: with a project beside a chat all of the project goes. A person is told so and asked, a
 * script gets what it got before, and the notes of a chat with a name of its own are found by its saved record.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore, type MemoryRecord } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveSessionRecord } from "./chat/session-controls.js";
import { ChatSessionStoreV2 } from "./chat/session-store-v2.js";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";
import { type EraseAskIo, selectorsAddUp } from "./memory-erase-ask.js";

const OTHER = "chat-0a1b2c3d-0000-4000-8000-000000000001";
const AGENT = { id: "a", name: "a", instructions: "x", model: "echo", tools: [] };
let folder: string;
let memory: string;
let sessions: string;

beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), "omega-erase-ask-"));
  mkdirSync(path.join(folder, ".omega"));
  memory = path.join(folder, ".omega", "chat-memory.json");
  sessions = path.join(folder, ".omega", "chat-sessions.json");
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(folder, { recursive: true, force: true });
});

const note = (sessionId: string, content: string, more: Partial<MemoryRecord> = {}) =>
  new FileMemoryStore(memory).put({
    ...{ scope: "workspace", workspaceId: "shop", agentId: "omega-chat", content },
    ...{ tags: ["task-outcome"], importance: 0.3, metadata: { sessionId }, ...more },
  });
const left = async (): Promise<string[]> =>
  (await new FileMemoryStore(memory).list()).map(({ content }) => content).sort();
/** A chat is saved with its first write, not when it opens. */
async function saveChat(sessionId: string, projectId: string, userId?: string): Promise<void> {
  const store = new ChatSessionStoreV2(sessions);
  const record = await resolveSessionRecord(store, AGENT, sessionId, projectId, userId);
  await store.update(record.id, {});
}

/** Two chats of the project shop with a fact, and one of another project that has the same name. */
async function shop(): Promise<void> {
  await note("main", "sailed to Oslo");
  await note(OTHER, "painted the shed");
  await note("main", "I like boats", { tags: ["user-fact"] });
  await note("main", "baked a cake", { workspaceId: "bakery" });
}

/** `answer`: what the person says; undefined where nobody is there. */
async function erase(args: readonly string[], answer?: boolean | (() => Promise<boolean>)) {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const io: MemoryCommandIo & EraseAskIo = {
    stdout: { write: (text: string) => out.push(text) },
    stderr: { write: (text: string) => err.push(text) },
    stdin: (async function* () {})(),
    isTty: answer !== undefined,
    confirm: (question) => {
      asked.push(question);
      return typeof answer === "function" ? answer() : Promise.resolve(answer === true);
    },
  };
  vi.spyOn(process.stderr, "write").mockImplementation((text) => err.push(String(text)) > 0);
  const receipts = ["--receipt-dir", path.join(folder, "receipts")];
  const code = await memoryCommand(["erase", "--store", memory, ...receipts, ...args], io);
  // The folder is of nobody: that its memory came from elsewhere is said each time, and is not what this is about.
  const said = err.filter((text) => !text.startsWith("[omega] The memory in "));
  return { code, out: out.join(""), err: said.join(""), asked };
}
const BOTH = ["--workspace-id", "shop", "--sessions", OTHER];

describe("a person who names a project and a chat", () => {
  it("reads how much goes, a saved fact among it, and that it is all of the project, before anything goes", async () => {
    await shop();
    const all = await left();
    const no = await erase(BOTH, false);
    expect(no.asked).toHaveLength(1);
    expect(no.asked[0]).toMatch(/^erase: 3 records match .*1 remembered fact/u);
    expect(no.asked[0]).toContain(
      "--workspace-id and --sessions add up: everything of the project shop goes, not only the chats you named.\nFor these chats alone, leave out --workspace-id.",
    );
    expect([no.code, no.out, no.err]).toEqual([1, "", "Nothing was erased.\n"]);
    expect(await left()).toEqual(all);
    const yes = await erase(BOTH, true);
    expect([yes.code, await left()]).toEqual([0, ["baked a cake"]]);
    expect(yes.out).not.toContain("remembers for all its chats"); // nothing of the project is left
  });

  it("reads the notes that go along too, and a yes takes what has come meanwhile", async () => {
    await note("", "bob's trip", { ownerId: "bob", metadata: {} });
    await note(OTHER, "painted the shed");
    const { code, asked } = await erase(["--user", "bob", "--sessions", OTHER], async () => {
      await note(OTHER, "and the door");
      return true;
    });
    expect(asked[0]).toMatch(
      /^erase: 1 record match .*\n {2}with 1 note that memory kept of this chat.*\n--user and --sessions add up/u,
    );
    expect([code, asked.length, await left()]).toEqual([0, 1, []]);
  });

  it("is told the same by the dry run, which asks nothing", async () => {
    await shop();
    const look = await erase([...BOTH, "--dry-run"], false);
    expect([look.code, look.asked]).toEqual([0, []]);
    expect(look.out).toMatch(
      /^erase: 3 records match .*1 remembered fact[^]*add up: everything of the project shop goes[^]*nothing erased \(--dry-run\)\n$/u,
    );
  });

  it("is not asked with one selector, with --yes or with --json", async () => {
    for (const args of [
      ["--sessions", OTHER],
      [...BOTH, "--yes"],
      [...BOTH, "--json"],
    ]) {
      await note(OTHER, "painted the shed");
      expect(await erase(args, false)).toMatchObject({ code: 0, asked: [] });
      expect(await left()).not.toContain("painted the shed");
    }
  });
});

it("a script erases what it erased before, and reads the same", async () => {
  await shop();
  const { code, out, err, asked } = await erase(BOTH);
  expect([code, asked, err, await left()]).toEqual([0, [], "", ["baked a cake"]]);
  expect(out).toMatch(/^erase: 3 records match \(workspace shop or session [^)]*\)/u);
  expect(out).not.toContain("add up");
});

it.each([
  [
    { workspaceId: "shop", sessionIds: ["a"] },
    /^--workspace-id and --sessions add up: everything of the project shop goes, not only/u,
  ],
  [
    { ownerId: "dana", sessionIds: ["a"] },
    /^--user and --sessions add up: everything of dana goes, not only the chats you named\.$/u,
  ],
  [
    { ownerId: "dana", workspaceId: "shop" },
    /add up: everything of the project shop and everything of dana goes\.$/u,
  ],
  [
    { ownerId: "dana", workspaceId: "shop", sessionIds: ["a"] },
    /^--user, --workspace-id and --sessions add up: /u,
  ],
  [{ workspaceId: "shop" }, undefined],
  [{ ownerId: "dana" }, undefined],
  [{ sessionIds: ["a", "b"] }, undefined],
])("%j", (selection, wanted) => {
  const said = selectorsAddUp(selection, (value) => value);
  if (wanted === undefined) expect(said).toBeUndefined();
  else expect(said).toMatch(wanted);
});

describe("a chat with a name of its own", () => {
  it("has its notes found by the project in its saved record, and no other's of that name", async () => {
    await shop();
    await saveChat("main", "shop");
    const { code, out } = await erase([
      "--sessions",
      "main",
      "--session-store",
      sessions,
      "--transcripts",
    ]);
    expect([code, out]).toEqual([
      0,
      expect.stringContaining("erased with 1 note that memory kept of this chat"),
    ]);
    expect(await left()).toEqual(["I like boats", "baked a cake", "painted the shed"]);
  });

  it("keeps them when no saved chat says of which project they are, and Omega says so", async () => {
    await shop();
    const all = await left();
    const stays =
      /2 notes of a chat named main stay: no chat of that name saved here is of their project\./u;
    const store = ["--session-store", sessions, "--transcripts"];
    const nothing = await erase(["--sessions", "main", ...store]);
    expect([nothing.code, nothing.err]).toEqual([1, expect.stringMatching(stays)]);
    expect(nothing.err).not.toContain("--workspace-id");
    const more = await erase(["--sessions", `main,${OTHER}`, ...store]);
    expect([more.code, more.out]).toEqual([0, expect.stringMatching(stays)]);
    expect(await left()).toEqual(all.filter((content) => content !== "painted the shed"));
  });

  it("keeps them when chats of that name are saved in two projects: nobody can say which one is meant", async () => {
    await shop();
    for (const project of ["shop", "bakery"]) await saveChat("main", project);
    const all = await left();
    const { code, err } = await erase(["--sessions", "main", "--session-store", sessions]);
    expect([code, await left()]).toEqual([1, all]);
    expect(err).toContain(
      "2 notes of a chat named main stay: chats of that name are saved in 2 projects.",
    );
    // So nobody is told to name the chat alone.
    const look = await erase(["--workspace-id", "shop", "--sessions", "main", "--dry-run"]);
    expect(look.out).toContain(
      "add up: everything of the project shop goes, not only the chats you named.\nnothing",
    );
  });

  it("whose own notes go leaves those of that name in a project where no such chat is saved, and says so", async () => {
    await shop();
    await saveChat("main", "bakery");
    const { code, out } = await erase(["--sessions", "main", "--session-store", sessions]);
    expect([code, await left()]).toEqual([
      0,
      ["I like boats", "painted the shed", "sailed to Oslo"],
    ]);
    expect(out).toContain(
      "1 note of a chat named main stays: no chat of that name saved here is of their project.",
    );
  });

  it("of another user is neither taken nor told of", async () => {
    await note("main", "dana's trip", { ownerId: "dana" });
    await saveChat("main", "shop", "dana");
    const { code, err } = await erase([
      "--sessions",
      "main",
      "--session-store",
      sessions,
      "--transcripts",
    ]);
    expect([code, await left()]).toEqual([1, ["dana's trip"]]);
    expect(err).not.toMatch(/note|dana/u);
  });
});

/** `omega memory erase` in a project whose chats and memory `/state move` copied to a state folder: the copy goes too, or the answer does not say verified. */
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type AgentSpec, FileMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  openChatSessionStore,
  persistTranscript,
  resolveSessionRecord,
} from "./chat/session-controls.js";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { withConfiguredChatStateDirectory } from "./chat/state-directory.js";
import { copyWorkspaceChatState, createStateSlashCommand } from "./chat/state-move.js";
import { memoryCommand } from "./memory-command.js";
import { sessionsCommand } from "./sessions-command.js";

const AGENT: AgentSpec = { id: "chat", name: "Chat", instructions: "Chat.", model: "fixture" };
const START = process.cwd();
const canClose = process.platform !== "win32" && process.getuid?.() !== 0;
let top: string;
let state: string;
let project: string;
/** What went to stderr, as a refusal does. */
let said: string;

/** The memory of a folder nobody trusts is not copied. */
const trust = (workspaceRoot: string): void =>
  void recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "test" });

async function chat(folder: string, sessionId: string, words: string): Promise<void> {
  const store = openChatSessionStore([], folder);
  const record = await resolveSessionRecord(
    store,
    { ...AGENT, instructions: `Chat.\n\n- Working directory: ${folder}` },
    sessionId,
    path.basename(folder),
    undefined,
  );
  await persistTranscript(store, record.id, [{ role: "user", content: words }]);
}
async function remember(folder: string, content: string): Promise<void> {
  await new FileMemoryStore(path.join(folder, ".omega", "chat-memory.json")).put({
    kind: "semantic",
    scope: "workspace",
    workspaceId: path.basename(folder),
    content,
    tags: [],
    importance: 0.5,
  });
}
/** Every file below `folder` in which `words` stand. */
const filesWith = (folder: string, words: string): string[] =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => readFileSync(file, "utf8").includes(words));
const bytesIn = (place: string): string[] =>
  (statSync(place).isFile() ? [place] : filesWith(place, "")).map((file) =>
    readFileSync(file, "utf8"),
  );
const factsIn = async (folder: string): Promise<unknown[]> =>
  (await new FileMemoryStore(path.join(folder, "chat-memory.json")).list()).map(
    ({ content }) => content,
  );

/** `/state move` of `folder` with the setting `name`, which is gone again after it. The folder it copied to. */
async function move(folder: string, name = "OMEGA_STATE_DIR"): Promise<string> {
  const moved = await copyWorkspaceChatState(folder, { ...process.env, [name]: state });
  expect(moved).toMatchObject({ ok: true });
  return moved.target;
}
async function run(folder: string, command: typeof memoryCommand, args: string[]) {
  vi.spyOn(process, "cwd").mockReturnValue(folder);
  process.chdir(folder);
  let out = "";
  const io = {
    stdout: { write: (text: string) => (out += text) },
    stdin: (async function* () {})(),
  };
  try {
    said = "";
    const code = await command(args, io);
    return { code, out: out + said };
  } finally {
    process.chdir(START); // the folder of the test is removed after it
  }
}
const erase = (folder: string, ...flags: string[]) =>
  run(folder, memoryCommand, ["erase", ...flags]);
const BY_NAME = ["--sessions", "s1", "--transcripts"];

beforeEach(async () => {
  top = realpathSync.native(mkdtempSync(path.join(tmpdir(), "omega-erase-moved-")));
  state = path.join(top, "state");
  project = path.join(top, "boats");
  for (const folder of [state, project]) mkdirSync(folder);
  vi.stubEnv("OMEGA_HOME", path.join(top, "home"));
  for (const name of ["OMEGA_PROFILE", "OMEGA_STATE_DIR", "OMEGA_CHAT_STATE_DIR"])
    vi.stubEnv(name, undefined);
  said = "";
  vi.spyOn(process.stderr, "write").mockImplementation((text) => {
    said += String(text);
    return true;
  });
  trust(project);
  await chat(project, "s1", "a boat called Zephyr");
  await chat(project, "s2", "a cat called Nougatine");
  await remember(project, "the boat is Zephyr");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(top, { recursive: true, force: true });
});

describe("omega memory erase after /state move", () => {
  it("erases from the copy too when the setting is not there, and keeps the other chats", async () => {
    const copy = await move(project);
    expect(filesWith(copy, "Zephyr")).not.toEqual([]);
    const tried = await erase(project, ...BY_NAME, "--dry-run");
    expect(tried.out).toContain("2 chat sessions match");
    expect(filesWith(copy, "Zephyr")).not.toEqual([]);
    const done = await erase(project, ...BY_NAME);
    expect(done).toMatchObject({ code: 0, out: expect.stringContaining("2 verified") });
    expect(filesWith(top, "Zephyr")).toEqual([]);
    expect(filesWith(copy, "Nougatine")).not.toEqual([]);
    expect(await factsIn(copy)).toEqual(["the boat is Zephyr"]);
    expect((await erase(project, "--workspace-id", "boats")).code).toBe(0);
    expect(await factsIn(copy)).toEqual([]);
    expect((await erase(project, "--verify-receipts")).code).toBe(0);
  });

  it("sees a chat that is put back in the copy when the receipts are checked", async () => {
    const copy = await move(project);
    cpSync(copy, path.join(top, "before"), { recursive: true });
    expect((await erase(project, ...BY_NAME)).code).toBe(0);
    rmSync(copy, { recursive: true });
    renameSync(path.join(top, "before"), copy);
    expect(await erase(project, "--verify-receipts")).toMatchObject({
      code: 3,
      out: expect.stringContaining("the chat session is in the store again"),
    });
  });

  it("is the same with the setting, and takes one copy once", async () => {
    await move(project);
    vi.stubEnv("OMEGA_STATE_DIR", state);
    const done = await erase(project, ...BY_NAME);
    expect(done).toMatchObject({ code: 0, out: expect.stringContaining("2 chat sessions match") });
    expect(filesWith(top, "Zephyr")).toEqual([]);
  });

  it.each([false, true])(
    "does not say verified when the copy is not there, until its line in the list is deleted; with the setting: %s",
    async (isSet) => {
      const copy = await move(project);
      renameSync(copy, path.join(top, "elsewhere"));
      if (isSet) vi.stubEnv("OMEGA_STATE_DIR", state);
      const done = await erase(project, ...BY_NAME);
      expect(done).toMatchObject({ code: 3, out: expect.stringContaining(copy) });
      expect(done.out).toContain("which is not there now");
      expect(done.out).toContain("0 verified");
      expect(done.out).toContain(path.join(top, "home", "state-copies"));
      writeFileSync(path.join(top, "home", "state-copies"), "");
      const next = await erase(project, "--sessions", "s2", "--transcripts");
      expect(next).toMatchObject({ code: 0, out: expect.stringContaining("1 verified") });
    },
  );

  it.skipIf(!canClose)(
    "does not say verified when the copy cannot be read, and does after a second erase",
    async () => {
      const copy = await move(project);
      chmodSync(copy, 0);
      const flags = ["--workspace-id", "boats", "--transcripts"];
      const done = await erase(project, ...flags);
      const checked = await erase(project, "--verify-receipts");
      chmodSync(copy, 0o700);
      expect(done.code).toBe(3);
      expect(done.out).toContain("1 erased, 0 verified");
      expect(done.out).toContain("2 chat sessions erased, 0 verified");
      expect(done.out).toMatch(
        new RegExp(
          `copy made by /state move in .*${path.basename(copy)}, which cannot be read \\(EACCES\\)`,
          "u",
        ),
      );
      expect(checked).toMatchObject({
        code: 3,
        out: expect.stringContaining("not checked: a copy made by /state move"),
      });
      expect(checked.out).not.toContain("does not read as the erase wrote it");
      expect((await erase(project, ...flags)).code).toBe(0);
      expect(filesWith(state, "Zephyr")).toEqual([]);
      expect(await factsIn(copy)).toEqual([]);
    },
  );

  it.skipIf(!canClose)(
    "leaves the copy as it is when a part of it cannot be read, and takes it when it can again",
    async () => {
      const copy = await move(project);
      for (const part of [
        "chat-sessions.v2/records",
        "chat-sessions.v2/index.json",
        "chat-memory.json",
      ]) {
        const file = path.join(copy, part);
        const { mode } = statSync(file);
        chmodSync(file, 0);
        const done = await erase(project, ...BY_NAME);
        chmodSync(file, mode);
        expect(done.out).toContain(`because ${file} cannot be read`);
        expect(done.out).not.toContain(" 1 verified");
        expect([1, 3]).toContain(done.code); // the project's own chat is gone after the first
        expect(filesWith(path.join(copy, "chat-sessions.v2", "records"), "Zephyr")).toHaveLength(1);
      }
      expect(await erase(project, ...BY_NAME)).toMatchObject({
        code: 0,
        out: expect.stringContaining("1 verified"),
      });
    },
  );

  it("keeps the chats and the memory of another project with a chat of the same name", async () => {
    const other = path.join(top, "birds");
    mkdirSync(other);
    trust(other);
    await chat(other, "s1", "a bird called Kiwi");
    await remember(other, "the bird is Kiwi");
    const copies = [await move(project), await move(other)];
    expect((await erase(project, ...BY_NAME, "--workspace-id", "boats")).code).toBe(0);
    expect(filesWith(state, "Zephyr")).toEqual([]);
    expect(filesWith(copies[1]!, "Kiwi")).not.toEqual([]);
    expect(await factsIn(copies[1]!)).toEqual(["the bird is Kiwi"]);
  });

  it("only names a folder that several projects share, until the setting names it", async () => {
    const other = path.join(top, "birds");
    mkdirSync(other);
    trust(other);
    await chat(other, "s1", "a bird called Kiwi");
    await move(project, "OMEGA_CHAT_STATE_DIR");
    await move(other, "OMEGA_CHAT_STATE_DIR");
    const done = await erase(project, ...BY_NAME);
    expect(done).toMatchObject({
      code: 3,
      out: expect.stringContaining("set OMEGA_CHAT_STATE_DIR to that folder and run this again"),
    });
    expect(done.out).toContain("0 verified");
    expect(filesWith(state, "Zephyr")).not.toEqual([]);
    vi.stubEnv("OMEGA_CHAT_STATE_DIR", state);
    expect((await erase(project, ...BY_NAME)).code).toBe(0);
    expect(filesWith(state, "Zephyr")).toEqual([]);
    expect(filesWith(state, "Kiwi")).not.toEqual([]);
  });

  /** Puts a part of the copy elsewhere, with a link in its place, as a person does who needs the room. */
  const linkAway = (copy: string, part: string): string => {
    const at = path.join(copy, part);
    const target = path.join(top, "disk");
    renameSync(at, target);
    symlinkSync(target, at);
    return target;
  };

  it.skipIf(process.platform === "win32").each([
    ["the copy itself", "", false],
    ["the copy itself, with the setting", "", true],
    ["its saved chats", "chat-sessions.v2", false],
    ["the folder of its records", "chat-sessions.v2/records", false],
  ])("follows a link where a chat does: %s", async (_what, part, isSet) => {
    const copy = await move(project);
    linkAway(copy, part);
    if (isSet) vi.stubEnv("OMEGA_STATE_DIR", state);
    const done = await erase(project, ...BY_NAME);
    expect(done).toMatchObject({ code: 0, out: expect.stringContaining("2 verified") });
    expect(filesWith(top, "a boat called Zephyr")).toEqual([]);
    expect(filesWith(path.join(top, "disk"), "Nougatine")).not.toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "follows no other link in the copy, and names it",
    async () => {
      const copy = await move(project);
      const target = linkAway(copy, "chat-memory.json");
      const before = readFileSync(target, "utf8");
      const done = await erase(project, "--workspace-id", "boats");
      expect(done).toMatchObject({
        code: 3,
        out: expect.stringContaining("is a link to another place"),
      });
      expect(done.out).toContain(path.join(copy, "chat-memory.json"));
      expect(done.out).toContain("1 erased, 0 verified");
      expect(readFileSync(target, "utf8")).toBe(before);
      rmSync(path.join(copy, "chat-memory.json"));
      renameSync(target, path.join(copy, "chat-memory.json"));
      expect((await erase(project, "--workspace-id", "boats")).code).toBe(0);
      expect(await factsIn(copy)).toEqual([]);
    },
  );

  it.skipIf(process.platform === "win32").each([false, true])(
    "leaves the chat of another project that a link leads to from the place of the copy, with the setting: %s",
    async (isSet) => {
      const other = path.join(top, "birds");
      mkdirSync(other);
      trust(other);
      await chat(other, "s1", "a bird called Kiwi");
      await remember(other, "the bird is Kiwi");
      const copy = await move(project);
      renameSync(copy, path.join(top, "away"));
      symlinkSync(path.join(other, ".omega"), copy);
      if (isSet) vi.stubEnv("OMEGA_STATE_DIR", state);
      if (isSet) await chat(project, "s1", "a boat called Zephyr, too"); // it is saved behind the link
      const done = await erase(project, ...BY_NAME, "--workspace-id", "boats");
      expect(done).toMatchObject({ code: 3, out: expect.stringContaining(copy) });
      expect(done.out).toContain("which is not known to be there now");
      expect(done.out).toContain(", 0 verified");
      expect(filesWith(project, "Zephyr")).toEqual([]);
      expect(filesWith(other, "Zephyr")).toEqual([]);
      expect(
        filesWith(path.join(other, ".omega", "chat-sessions.v2", "records"), "Kiwi"),
      ).toHaveLength(1);
      expect(await factsIn(path.join(other, ".omega"))).toEqual(["the bird is Kiwi"]);
      if (!isSet) return;
      const named = await erase(project, ...BY_NAME);
      expect(named.out).toContain(
        "1 chat session of the same name in the store that several projects use",
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "says so when other projects save their chats in the folder of this one",
    async () => {
      const other = path.join(top, "birds");
      mkdirSync(other);
      symlinkSync(path.join(project, ".omega"), path.join(other, ".omega"));
      await chat(other, "s1", "a bird called Kiwi");
      const line = "1 chat session of the same name in the store that several projects use";
      const tried = await erase(project, ...BY_NAME, "--dry-run");
      expect(tried.out).toContain(`not in the erase: ${line}`);
      const own = await erase(other, ...BY_NAME);
      expect(own).toMatchObject({ code: 0, out: expect.stringContaining("1 verified") });
      expect(own.out).toContain(line);
      expect(
        filesWith(path.join(project, ".omega", "chat-sessions.v2", "records"), "Zephyr"),
      ).toHaveLength(1);
      expect((await erase(project, ...BY_NAME)).out).not.toContain("of the same name");
    },
  );

  it.skipIf(process.platform === "win32")(
    "names the list of the other project's chats when only the folder of the records is a link",
    async () => {
      const other = path.join(top, "birds");
      const chats = path.join(".omega", "chat-sessions.v2");
      mkdirSync(path.join(other, chats), { recursive: true });
      symlinkSync(path.join(project, chats, "records"), path.join(other, chats, "records"));
      await chat(other, "s1", "a bird called Kiwi");
      await chat(project, "s3", "a fish called Nemo");
      const list = path.join(project, chats, "index.json");
      expect(filesWith(project, "Kiwi")).toContain(list);
      expect(await erase(other, ...BY_NAME)).toMatchObject({
        code: 3,
        out: expect.stringMatching(
          /chat session s1 erased .* held by file \S+boats\S+index\.json · VERIFY FAILED/u,
        ),
      });
      expect(filesWith(top, "Kiwi")).toEqual([list]);
      // The way on that the docs give: Omega makes the list again.
      rmSync(list);
      await chat(project, "s3", "a fish called Nemo");
      expect(filesWith(top, "Kiwi")).toEqual([]);
      expect(filesWith(path.join(project, chats, "records"), "Zephyr")).toHaveLength(1);
    },
  );

  it.skipIf(process.platform === "win32")(
    "names the list of each project that saves its records in the same folder, on both ends of the link",
    async () => {
      const chats = path.join(".omega", "chat-sessions.v2");
      const common = path.join(top, "common");
      const birds = path.join(top, "birds");
      const fish = path.join(top, "fish");
      const eels = path.join(top, "eels");
      const list = (folder: string): string => path.join(folder, chats, "index.json");
      const share = (folder: string, records: string): void => {
        mkdirSync(path.join(folder, chats), { recursive: true });
        symlinkSync(records, path.join(folder, chats, "records"));
      };
      const held = (what: string) => ({
        code: 3,
        out: expect.stringContaining(`held by ${what} · VERIFY FAILED`),
      });
      mkdirSync(common);
      for (const folder of [birds, fish]) share(folder, common);
      await chat(birds, "s1", "a bird called Kiwi");
      const alone = await erase(birds, ...BY_NAME);
      expect(alone).toMatchObject({ code: 0, out: expect.stringContaining("verified ✓") });
      await chat(birds, "s1", "a bird called Kiwi");
      await chat(fish, "s1", "a fish called Nemo");
      expect(filesWith(fish, "Kiwi")).toContain(list(fish));
      expect(await erase(birds, ...BY_NAME)).toMatchObject(held(`file ${list(fish)}`));
      // That project is in another folder now: its list is somewhere, and not found.
      await chat(birds, "s1", "a bird called Kiwi");
      renameSync(fish, path.join(top, "fish-2"));
      expect(await erase(birds, ...BY_NAME)).toMatchObject(
        held(
          `the list of the chats in ${common} that another project keeps, which cannot be found`,
        ),
      );
      expect(filesWith(common, "Nemo")).toHaveLength(1);
      // The project that a link leads to: another one lists its chats too.
      share(eels, path.join(project, chats, "records"));
      await chat(eels, "e1", "an eel called Moray");
      expect(filesWith(eels, "Zephyr")).toContain(list(eels));
      expect(await erase(project, ...BY_NAME)).toMatchObject(held(`file ${list(eels)}`));
    },
    60_000,
  );

  it("takes no folder that is not a state folder of one project, also from its own list", async () => {
    const other = path.join(top, "birds");
    await chat(other, "s1", "a bird called Kiwi");
    mkdirSync(path.join(top, "home"), { recursive: true });
    const line = JSON.stringify({ from: project, to: path.join(other, ".omega") });
    writeFileSync(path.join(top, "home", "state-copies"), `${line}\n`);
    const done = await erase(project, ...BY_NAME);
    expect(done).toMatchObject({
      code: 3,
      out: expect.stringContaining("is not named as the state folder"),
    });
    expect(filesWith(other, "Kiwi")).not.toEqual([]);
  });

  it("with --store or --session-store takes that one store only, and names what the copy holds", async () => {
    const copy = await move(project);
    const memory = path.join(".omega", "chat-memory.json");
    const one = await erase(project, "--workspace-id", "boats", "--store", memory);
    expect(one).toMatchObject({
      code: 3,
      out: expect.stringContaining("1 memory record in the copy that /state move made (--store "),
    });
    expect(one.out).toContain("1 erased, 0 verified");
    expect(await factsIn(copy)).toEqual(["the boat is Zephyr"]);
    const store = path.join(".omega", "chat-sessions.json");
    const chats = await erase(project, ...BY_NAME, "--session-store", store);
    expect(chats).toMatchObject({
      code: 3,
      out: expect.stringContaining("1 chat session in another store"),
    });
    expect(chats.out).toContain("1 chat session erased, 0 verified");
  });

  describe("when the project has another place now", () => {
    const now = (): string => path.join(top, "ships");
    const isNamed = async (copy: string): Promise<void> => {
      const done = await erase(now(), ...BY_NAME);
      expect(done).toMatchObject({ code: 3, out: expect.stringContaining(copy) });
      expect(done.out).toContain(`when this project was in ${project}`);
      expect(done.out).toContain("1 chat session erased, 0 verified");
      expect(filesWith(copy, "Zephyr")).not.toEqual([]);
      // The second erase finds the chat in no store of the project, and the receipt tells of the copy.
      const again = await erase(now(), ...BY_NAME);
      expect(again).toMatchObject({ code: 1, out: expect.stringContaining(copy) });
      expect(await erase(now(), "--verify-receipts")).toMatchObject({
        code: 3,
        out: expect.stringContaining(copy),
      });
    };

    it("names the copy, erases nothing in it, and takes it again in the old place", async () => {
      const copy = await move(project);
      renameSync(project, now());
      await isNamed(copy);
      renameSync(now(), project);
      expect(await erase(project, ...BY_NAME)).toMatchObject({
        code: 0,
        out: expect.stringContaining("1 verified"),
      });
      expect(filesWith(path.join(copy, "chat-sessions.v2"), "Zephyr")).toEqual([]);
    });

    it("also when it was copied there and removed here, or another project is here", async () => {
      const copy = await move(project);
      cpSync(project, now(), { recursive: true });
      expect((await erase(now(), "--sessions", "s2", "--transcripts")).code).toBe(0);
      rmSync(project, { recursive: true });
      mkdirSync(project);
      await chat(project, "s1", "a train");
      await isNamed(copy);
    });

    it("also for the memory alone", async () => {
      const copy = await move(project);
      renameSync(project, now());
      trust(now());
      const done = await erase(now(), "--workspace-id", "boats");
      expect(done).toMatchObject({ code: 3, out: expect.stringContaining(copy) });
      expect(done.out).toContain("1 erased, 0 verified");
      expect(await factsIn(copy)).toEqual(["the boat is Zephyr"]);
    });

    it("in a folder that several projects share: named until the setting names it, then erased", async () => {
      const copy = await move(project, "OMEGA_CHAT_STATE_DIR");
      writeFileSync(path.join(project, ".omega", "workspace-id"), "boats\n"); // as a chat saves it
      renameSync(project, now());
      const done = await erase(now(), "--sessions", "s2", "--transcripts");
      expect(done).toMatchObject({ code: 3, out: expect.stringContaining(copy) });
      expect(done.out).toContain("where several projects keep their chats");
      vi.stubEnv("OMEGA_CHAT_STATE_DIR", state);
      const next = await erase(now(), ...BY_NAME);
      expect(next).toMatchObject({ code: 0, out: expect.stringContaining("2 verified") });
      expect(filesWith(path.join(copy, "chat-sessions.v2"), "Zephyr")).toEqual([]);
    });

    it("names it for no other project", async () => {
      await move(project);
      const other = path.join(top, "birds");
      mkdirSync(other);
      await chat(other, "s1", "a bird called Kiwi");
      rmSync(project, { recursive: true });
      const done = await erase(other, ...BY_NAME);
      expect(done).toMatchObject({ code: 0, out: expect.stringContaining("1 verified") });
      expect(done.out).not.toContain("/state move");
    });
  });

  it("erases from the copy when `chat.stateDir` named the folder and is gone again", async () => {
    mkdirSync(path.join(top, "home"), { recursive: true });
    const config = path.join(top, "home", "config.json");
    writeFileSync(config, JSON.stringify({ chat: { stateDir: state } }));
    // As a chat starts: chat-command.ts and tui/entry.tsx.
    const io = withConfiguredChatStateDirectory({ env: process.env }, project, state);
    let out = "";
    const command = createStateSlashCommand({
      io: { ...io, stdout: { write: (text: string) => (out += text) } } as never,
      json: false,
      workspaceRoot: project,
      configuredStateDir: state,
    });
    await command.run("/state move", {} as never);
    expect(out).toContain("Copied 2 chats");
    rmSync(config);
    const done = await erase(project, ...BY_NAME);
    expect(done).toMatchObject({ code: 0, out: expect.stringContaining("2 verified") });
    expect(filesWith(path.join(state, "projects"), "a boat called Zephyr")).toEqual([]);
  });

  it.skipIf(!canClose)("names a copy that it can read and not change", async () => {
    const copy = await move(project);
    chmodSync(copy, 0o500);
    const done = await erase(project, ...BY_NAME);
    chmodSync(copy, 0o700);
    expect(done).toMatchObject({
      code: 3,
      out: expect.stringContaining("cannot be read or changed"),
    });
    expect(done.out).toContain("0 verified");
  });

  describe.skipIf(!canClose)("an index of the chats that cannot be read", () => {
    const INDEX = path.join("chat-sessions.v2", "index.json");
    const closed = async (folder: string, name = INDEX): Promise<string> => {
      const file = path.join(folder, name);
      if (name !== INDEX) renameSync(path.join(folder, INDEX), file);
      expect(readFileSync(file, "utf8")).toContain("a boat called Zephyr");
      chmodSync(file, 0);
      return file;
    };

    it.each(["the project", "the state folder in use"])(
      "in %s: it is written anew, and nothing of the chat stays",
      async (where) => {
        const copy = await move(project);
        if (where !== "the project") vi.stubEnv("OMEGA_STATE_DIR", state);
        const file = await closed(where === "the project" ? path.join(project, ".omega") : copy);
        expect((await erase(project, ...BY_NAME)).code).toBe(0);
        expect(filesWith(top, "a boat called Zephyr")).toEqual([]);
        expect(readFileSync(file, "utf8")).toContain("a cat called Nougatine");
      },
    );

    it("does not verify the receipts then", async () => {
      expect((await erase(project, ...BY_NAME)).code).toBe(0);
      expect((await erase(project, "--verify-receipts")).code).toBe(0);
      const file = path.join(project, ".omega", INDEX);
      chmodSync(file, 0);
      expect((await erase(project, "--verify-receipts")).code).toBe(3);
    });

    it("one that a chat has set aside is named, and the same erase takes the words after the repair", async () => {
      const file = await closed(path.join(project, ".omega"), `${INDEX}.corrupt-1`);
      expect(await erase(project, ...BY_NAME)).toMatchObject({
        code: 3,
        out: expect.stringContaining(`${path.basename(file)}, which cannot be read`),
      });
      chmodSync(file, 0o600);
      expect(filesWith(top, "a boat called Zephyr")).toEqual([file]);
      expect((await erase(project, ...BY_NAME)).code).toBe(0);
      expect(filesWith(top, "a boat called Zephyr")).toEqual([]);
    });
  });

  it("copies nothing when the Omega home cannot take the note", async () => {
    mkdirSync(path.join(top, "home", "state-copies"), { recursive: true });
    const moved = await copyWorkspaceChatState(project, { ...process.env, OMEGA_STATE_DIR: state });
    expect(moved).toMatchObject({
      ok: false,
      copied: [],
      error: expect.stringContaining("the Omega home could not take the note"),
    });
    expect(filesWith(state, "Zephyr")).toEqual([]);
  });
});

describe("a chat deleted after /state move", () => {
  const remove = async () =>
    JSON.parse(
      (
        await run(project, sessionsCommand as typeof memoryCommand, [
          "rm",
          "s1",
          "--confirm",
          "--json",
        ])
      ).out,
    ).sessionDelete;

  it.each(["in the project", "in the state folder"])(
    "%s: the answer names the copy that stays",
    async (where) => {
      const copy = await move(project);
      if (where !== "in the project") vi.stubEnv("OMEGA_STATE_DIR", state);
      const left = where === "in the project" ? copy : path.join(project, ".omega");
      const answer = await remove();
      expect(answer).toMatchObject({ ok: true });
      expect(answer.stillThere[0]).toMatch(
        /^a copy of the chat in .*\(omega memory erase --sessions/u,
      );
      expect(answer.stillThere[0]).toContain(path.basename(left));
      expect(filesWith(left, "Zephyr")).not.toEqual([]);
      expect((await erase(project, ...BY_NAME)).code).toBe(0);
      expect(filesWith(top, "Zephyr")).toEqual([]);
    },
  );

  it("names the list of the copies when it cannot be read", async () => {
    await move(project);
    const list = path.join(top, "home", "state-copies");
    rmSync(list);
    mkdirSync(list);
    const done = await run(project, sessionsCommand, ["rm", "s1", "--confirm"]);
    expect(done.out).toContain(`any folder that ${list} names`);
  });

  it("names none when no other folder holds the chat", async () => {
    expect(JSON.stringify(await remove())).not.toContain("a copy of the chat");
    expect(existsSync(path.join(top, "home", "state-copies"))).toBe(false);
  });
});

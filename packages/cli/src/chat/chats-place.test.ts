/** The saved chats of a project that a link leads to another project: used in a folder nobody trusted only by the person who shared them that way. */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentSpec } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { firstStartPath, noteFirstStart } from "../first-start.js";
import { memoryCommand } from "../memory-command.js";
import {
  openChatSessionStore,
  peekChatSessions,
  persistTranscript,
  resolveSessionRecord,
  resolveSessionStorePath,
} from "./session-controls.js";
import { createTrajectDbBridge } from "./trajectdb-bridge.js";

const AGENT: AgentSpec = { id: "chat", name: "Chat", instructions: "Chat.", model: "fixture" };
const START = process.cwd();
const LINK = process.platform === "win32" ? "junction" : "dir";
let top: string;
let home: string;
/** The person's own project, and another folder that nobody has trusted. */
let mine: string;
let other: string;
let said: string;

const git = (...args: string[]): void =>
  void execFileSync("git", args, { cwd: other, stdio: "ignore" });
const wait = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));
const own = (folder: string): string => path.join(folder, ".omega", "chat-sessions.json");
const ids = async (folder: string, args: string[] = []): Promise<unknown[]> =>
  (await peekChatSessions(args, folder)).map((record) => record.metadata?.chatSessionId);
async function chat(folder: string, sessionId: string, args: string[] = []): Promise<void> {
  const store = openChatSessionStore(args, folder);
  const record = await resolveSessionRecord(store, AGENT, sessionId, "project", undefined);
  await persistTranscript(store, record.id, [{ role: "user", content: "SYNTH words" }]);
}

beforeEach(async () => {
  top = realpathSync.native(mkdtempSync(path.join(tmpdir(), "omega-chats-place-")));
  home = path.join(top, "home");
  mine = path.join(top, "mine");
  other = path.join(top, "other");
  for (const folder of [mine, other]) mkdirSync(folder);
  mkdirSync(home, { mode: 0o700 });
  vi.stubEnv("OMEGA_HOME", home);
  for (const name of ["OMEGA_PROFILE", "OMEGA_STATE_DIR", "OMEGA_CHAT_STATE_DIR"])
    vi.stubEnv(name, undefined);
  said = "";
  vi.spyOn(process.stderr, "write").mockImplementation((text) => {
    said += String(text);
    return true;
  });
  await chat(mine, "mine-1");
  expect(said).toBe("");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(top, { recursive: true, force: true });
});

/** A link that has been there since before this release, with a chat after it. */
async function sharedBefore(): Promise<void> {
  symlinkSync(path.join(mine, ".omega"), path.join(other, ".omega"), LINK);
  await wait();
  const turn = { goal: "g", model: "m", workspace: other, status: "completed" as const };
  await createTrajectDbBridge({ workspaceRoot: other, autoDetect: false }).recordTurn(turn);
  await wait();
  rmSync(firstStartPath(), { force: true });
  noteFirstStart(process.env, { installedAt: Date.now() + 3_600_000 });
  await wait();
}

it("chats the person shared with a link before this release are used on, without a word", async () => {
  await sharedBefore();
  expect(await ids(other)).toEqual(["mine-1"]);
  await chat(other, "other-1");
  expect(await ids(mine)).toEqual(["mine-1", "other-1"]);
  expect(said).toBe("");
});

/** The parts of a project's `.omega` that a link can stand for. The last is the file of one chat. */
const PARTS = [
  ["the .omega folder", ""],
  ["the folder of the chats", "chat-sessions.v2"],
  ["one chat file", "one"],
] as const;
/** Links that part of the other folder's `.omega` to the person's project, with `link`. */
function linkPart(part: string, link: typeof symlinkSync): void {
  const records = path.join("chat-sessions.v2", "records");
  const [record] = readdirSync(path.join(mine, ".omega", records));
  const name = part === "one" ? path.join(records, String(record)) : part;
  if (part !== "") mkdirSync(path.dirname(path.join(other, ".omega", name)), { recursive: true });
  const target = path.join(mine, ".omega", name);
  link(target, path.join(other, ".omega", name), part === "one" ? undefined : LINK);
}
const inRepository = [
  ["in a repository", true],
  ["outside a repository", false],
] as const;

describe("chats behind a link of the person's own, which git does not track", () => {
  it.each(
    PARTS.flatMap(([what, part]) => inRepository.map((one) => [what, part, ...one] as const)),
  )(
    "are used without a word, however new the link is: %s, %s%s",
    async (_what, part, _where, repository) => {
      if (part === "one" && process.platform === "win32") return; // a link to a file needs a right there
      if (repository) git("init", "-q");
      linkPart(part, symlinkSync);
      expect(resolveSessionStorePath([], other)).toBe(own(other));
      expect(await ids(other)).toEqual(["mine-1"]);
      await chat(other, "other-1");
      expect(await ids(other)).toContain("other-1");
      expect(await ids(mine)).toEqual(part === "one" ? ["mine-1"] : ["mine-1", "other-1"]);
      expect(said).toBe("");
      expect(existsSync(path.join(home, "chats-apart"))).toBe(false);
    },
  );

  it("are set aside when git cannot say whether it tracks the link, and the line says that", async () => {
    git("init", "-q");
    linkPart("", symlinkSync);
    vi.stubEnv("PATH", path.join(top, "no-programs"));
    expect(await ids(other)).toEqual([]);
    await chat(other, "other-1");
    expect(await ids(mine)).toEqual(["mine-1"]);
    expect(said).toContain("and git could not say whether it tracks the link. They are not used");
  });
});

it("a project's own chats stay where they are", async () => {
  await chat(other, "other-1");
  expect(resolveSessionStorePath([], other)).toBe(own(other));
  expect(await ids(other)).toEqual(["other-1"]);
  expect(said).toBe("");
});

describe("omega memory erase --transcripts", () => {
  /** `omega memory erase` of the project's chats, run in `folder`. */
  async function erase(folder: string, ...flags: string[]) {
    vi.spyOn(process, "cwd").mockReturnValue(folder);
    process.chdir(folder);
    let out = "";
    const io = {
      stdout: { write: (text: string) => (out += text) },
      stdin: (async function* () {})(),
    };
    const args = ["erase", "--workspace-id", "project", "--transcripts", "--store", "none.json"];
    try {
      return { code: await memoryCommand([...args, ...flags], io), out: () => out + said };
    } finally {
      process.chdir(START); // the folder of the test is removed after it
    }
  }

  it.each(inRepository)(
    "erases the chats and the user's tasks behind a link of the person's own: %s",
    async (_where, repository) => {
      if (repository) git("init", "-q");
      const tasks = path.join(mine, ".omega", "scheduled-tasks.json");
      const task = { id: "t1", prompt: "SYNTH", cron: "0 9 * * *", userId: "dana" };
      writeFileSync(tasks, JSON.stringify([task]));
      linkPart("", symlinkSync);
      const done = await erase(other, "--user", "dana");
      expect(done.code).toBe(0);
      expect(done.out()).toContain("1 scheduled task erased");
      expect(JSON.parse(readFileSync(tasks, "utf8"))).toEqual([]);
      expect(done.out()).toContain("chat session mine-1 erased");
      expect(done.out()).not.toContain("were left as they are");
      expect(await ids(mine)).toEqual([]);
    },
  );

  it("changes the file itself when the single file of older chats is the person's own link", async () => {
    if (process.platform === "win32") return; // a link to a file needs a right there
    const store = path.join(mine, ".omega", "chat-sessions.v2");
    const [record] = readdirSync(path.join(store, "records"));
    const row = JSON.parse(readFileSync(path.join(store, "records", String(record)), "utf8"));
    rmSync(store, { recursive: true });
    writeFileSync(own(mine), JSON.stringify([row]));
    mkdirSync(path.join(other, ".omega"));
    symlinkSync(own(mine), own(other));
    const done = await erase(other);
    expect(done.code).toBe(0);
    expect(done.out()).toContain("chat session mine-1 erased");
    expect(JSON.parse(readFileSync(own(mine), "utf8"))).toEqual([]);
  });

  it("names a single chat file that is the person's own link: it stays", async () => {
    if (process.platform === "win32") return; // a link to a file needs a right there
    linkPart("one", symlinkSync);
    const none = await erase(other);
    expect(none.code).toBe(1);
    expect(none.out()).toContain("files of the saved chats that are links");
    await chat(other, "other-1");
    const done = await erase(other);
    expect(done.code).toBe(0);
    expect(done.out()).toContain("chat session other-1 erased");
    expect(done.out()).toContain(` to ${path.join(mine, ".omega", "chat-sessions.v2", "records")}`);
    expect(done.out()).toContain("the saved chats behind that link");
    expect(await ids(mine)).toEqual(["mine-1"]);
  });
});

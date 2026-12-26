// The chats of a person's other folders: which are found, that looking changes nothing there, and that opening one is a plain
// start in that folder which carries no permission along.
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { takeChatRelaunch } from "./chat-relaunch.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { notedChatFolders, registerLiveSession } from "./live-sessions.js";
import {
  flagThatHoldsBack,
  folderInWords,
  openChatInItsFolder,
  otherFolderArgs,
  otherFolderChats,
  shortFolderNames,
  stricterLevel,
} from "./other-folder-chats.js";
import {
  createForkedSession,
  openChatSessionStore,
  type OtherFolderChat,
} from "./session-controls.js";

/** Folders whose disk takes this long to answer, in ms. */
const slow = vi.hoisted(() => new Map<string, number>());
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const stat = async (file: string): Promise<unknown> => {
    const ms = slow.get(file);
    if (ms !== undefined) await new Promise((resolve) => setTimeout(resolve, ms));
    return await real.stat(file);
  };
  return { ...real, stat };
});

let base: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "other-folders-")));
  vi.stubEnv("HOME", base);
  vi.stubEnv("OMEGA_HOME", path.join(base, "home"));
  vi.stubEnv("OMEGA_STATE_DIR", "");
  vi.stubEnv("OMEGA_CHAT_STATE_DIR", undefined);
  env = process.env;
  takeChatRelaunch();
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

const folder = (name: string): string => {
  const full = path.join(base, name);
  mkdirSync(full, { recursive: true });
  return full;
};
/** A chat with these messages, saved in the folder as a chat there saves it. */
async function save(where: string, ...said: readonly string[]): Promise<string> {
  const history = said.flatMap((content) => [
    { role: "user" as const, content },
    { role: "assistant" as const, content: "an answer" },
  ]);
  const agent = { id: "omega-chat", name: "Omega", model: "stand-in", instructions: "" };
  const made = await createForkedSession(
    openChatSessionStore([], where),
    agent,
    `chat-${said[0]!.length}`,
    path.basename(where),
    history,
    "",
    undefined,
    undefined,
  );
  expect(made.ok).toBe(true);
  return made.sessionId;
}
const trust = (where: string, decision: "trusted" | "reduced"): void => {
  recordDirectoryTrustDecision({ workspaceRoot: where, decision, sessionId: "test", env });
};
/** A chat was once started there, and has ended. */
const started = (where: string): void =>
  registerLiveSession({ sessionId: "ended", workspace: where, surface: "fullscreen", env }).close();
const listed = (here: string) => otherFolderChats({ workspaceRoot: here, env });
const everything = (where: string): readonly string[] =>
  readdirSync(where, { recursive: true, encoding: "utf8" })
    .map((name) => `${name} ${statSync(path.join(where, name)).mtimeMs}`)
    .sort();

describe("the chats of other folders", () => {
  it("finds those of folders with a yes and of folders nobody answered for, never where the person said no", async () => {
    const [shop, blog, secret, here] = [
      folder("work/shop"),
      folder("blog"),
      folder("secret"),
      folder("new"),
    ];
    await save(shop, "fix the login page", "and the test");
    await save(blog, "write the first post");
    await save(secret, "what is this");
    await save(here, "a chat of this folder");
    trust(shop, "trusted");
    started(blog);
    started(secret);
    trust(secret, "reduced");
    started(here);
    const before = [shop, blog, secret].map(everything);
    const chats = await listed(here);
    expect(
      chats
        .map(({ firstMessage, folderName, folder: at, turns, current }) => ({
          firstMessage,
          folderName,
          at,
          turns,
          current,
        }))
        .sort((a, b) => a.at.localeCompare(b.at)),
    ).toEqual([
      {
        firstMessage: "write the first post",
        folderName: "blog",
        at: blog,
        turns: 1,
        current: false,
      },
      {
        firstMessage: "fix the login page",
        folderName: "shop",
        at: shop,
        turns: 2,
        current: false,
      },
    ]);
    // Looking writes, moves and makes nothing in them.
    expect([shop, blog, secret].map(everything)).toEqual(before);
  });

  it("passes over a folder that is gone, broken or empty, and a chat whose file is gone", async () => {
    const [gone, broken, empty, shop, here] = ["gone", "broken", "empty", "shop", "here"].map(
      folder,
    );
    for (const each of [gone!, broken!, empty!, shop!]) trust(each, "trusted");
    await save(gone!, "hello");
    rmSync(gone!, { recursive: true });
    mkdirSync(path.join(broken!, ".omega/chat-sessions.v2/records"), { recursive: true });
    writeFileSync(path.join(broken!, ".omega/chat-sessions.v2/index.json"), "{ not json");
    writeFileSync(path.join(broken!, ".omega/chat-sessions.v2/records/x.json"), "nor this");
    await save(shop!, "kept");
    const records = path.join(shop!, ".omega/chat-sessions.v2/records");
    const [kept] = readdirSync(records);
    await save(shop!, "its file is gone");
    for (const file of readdirSync(records)) if (file !== kept) rmSync(path.join(records, file));
    expect((await listed(here!)).map(({ firstMessage }) => firstMessage)).toEqual(["kept"]);
    expect(readdirSync(empty!)).toEqual([]);
  });

  it("does not wait for a disk that sleeps, and shows the other folders", async () => {
    const [here, ...others] = ["here", "one", "two", "three", "four"].map(folder);
    for (const each of others) {
      await save(each, `chat of ${path.basename(each)}`);
      trust(each, "trusted");
    }
    // The last trusted comes first: "four" answers, "three" sleeps, "two" answers.
    slow.set(others[2]!, 900);
    const begun = Date.now();
    const names = (await listed(here!)).map(({ folderName }) => folderName).sort();
    expect(names).toEqual(["four", "one", "two"]);
    expect(Date.now() - begun).toBeLessThan(1_800);
    // While that one still sleeps no second look begins, and once it woke up everything is there.
    expect(await listed(here!)).toEqual([]);
    slow.clear();
    await vi.waitFor(async () => expect(await listed(here!)).toHaveLength(4), { timeout: 5_000 });
    // With two that sleep nobody looks further: the chat needs the threads for its own files.
    slow.set(others[3]!, 900).set(others[2]!, 900);
    expect(await listed(here!)).toEqual([]);
    slow.clear();
    await vi.waitFor(async () => expect(await listed(here!)).toHaveLength(4), { timeout: 5_000 });
  });

  it("reads the records themselves when a row of the index is damaged", async () => {
    const [shop, here] = [folder("shop"), folder("here")];
    trust(shop, "trusted");
    for (const text of [
      "good",
      "a title that is a number",
      "a title that is an object",
      "an id that is a list",
      "its folder is a number",
    ])
      await save(shop, text);
    const file = path.join(shop, ".omega/chat-sessions.v2/index.json");
    const index = JSON.parse(readFileSync(file, "utf8")) as { entries: Record<string, unknown>[] };
    const row = (text: string) => index.entries.find(({ firstMessage }) => firstMessage === text)!;
    row("a title that is a number")["title"] = 5;
    row("a title that is an object")["title"] = {};
    row("an id that is a list")["chatSessionId"] = ["abc"];
    row("its folder is a number")["projectId"] = 7;
    writeFileSync(file, JSON.stringify(index));
    const chats = await listed(here);
    expect(chats.map(({ firstMessage }) => firstMessage).sort()).toEqual([
      "a title that is a number",
      "a title that is an object",
      "an id that is a list",
      "good",
      "its folder is a number",
    ]);
    for (const { id, title } of chats)
      expect([typeof id, typeof title]).toEqual(["string", "undefined"]);
  });

  it("keeps the notes of 300 folders at most, the last used ones", async () => {
    const notes = path.join(env.OMEGA_HOME!, "chat-folders");
    mkdirSync(notes, { recursive: true });
    for (let at = 0; at < 320; at += 1) {
      const file = path.join(notes, `${at.toString(16).padStart(16, "0")}.json`);
      writeFileSync(file, JSON.stringify({ folder: `/gone/${at}` }));
      utimesSync(file, 1_000 + at, 1_000 + at);
    }
    expect(notedChatFolders(env)).toHaveLength(300);
    expect(notedChatFolders(env)[0]).toBe("/gone/319");
    expect(readdirSync(notes)).toHaveLength(300);
  });

  it("names a folder by its last part, and by more of its path when two are called the same", () => {
    expect(shortFolderNames(["/a/work/shop", "/a/old/shop", "/a/blog"])).toEqual([
      "work/shop",
      "old/shop",
      "blog",
    ]);
    expect(shortFolderNames(["/shop"])).toEqual(["/shop"]);
    expect(shortFolderNames(["/a/x\u001b[31m"])[0]).not.toContain("\u001b");
    expect(folderInWords("/h/nik/work/shop", "/h/nik")).toBe("~/work/shop");
    expect(folderInWords("/srv/shop", "/h/nik")).toBe("/srv/shop");
    expect(folderInWords("/h/nik", "/h/nik")).toBe("~");
  });
});

describe("opening a chat of another folder", () => {
  const open = async (
    chat: Pick<OtherFolderChat, "id" | "folder">,
    launchArgs: readonly string[] = [],
    mode: "plan" | "default" | "full-access" = "default",
  ) => openChatInItsFolder({ chat, launchArgs, io: {}, env, mode });

  it("is a plain start there: no permission, model or folder of this chat goes along", async () => {
    const shop = folder("shop");
    const id = await save(shop, "fix the login page");
    trust(shop, "trusted");
    expect(
      await open(
        { id, folder: shop },
        [
          "--yolo",
          "--trust-directory=trusted",
          "--backend",
          "openai",
          "--model=gpt",
          "--workspace",
          "/x",
          "--fullscreen",
        ],
        "full-access",
      ),
    ).toBeUndefined();
    const asked = takeChatRelaunch();
    expect(asked).toMatchObject({
      args: ["--fullscreen", "--no-onboarding", "--session", id],
      cwd: shop,
      note: "Omega works in ~/shop now.",
    });
    expect(asked?.carried).toBeUndefined();
  });

  it("leaves the question about trust to the start there", async () => {
    const blog = folder("blog");
    const id = await save(blog, "write a post");
    started(blog);
    expect(await open({ id, folder: blog })).toBeUndefined();
    expect(takeChatRelaunch()?.args).toEqual(["--no-onboarding", "--session", id]);
  });

  it("keeps a level that is stricter than the one a start there has", async () => {
    const shop = folder("shop");
    const id = await save(shop, "hello");
    trust(shop, "trusted");
    expect(await open({ id, folder: shop }, [], "plan")).toBeUndefined();
    expect(takeChatRelaunch()).toMatchObject({
      carried: { mode: "plan" },
      note: "Omega works in ~/shop now. It keeps the stricter level of the chat you came from.",
    });
    expect(stricterLevel("default", "full-access")).toBe("default");
    expect(stricterLevel("auto-edit", "default")).toBeUndefined();
    expect(stricterLevel("full-access", "plan")).toBeUndefined();
  });

  it.each([
    [["--permission-profile", "ci"], "--permission-profile"],
    [["--model", "m", "--max-budget-usd=5"], "--max-budget-usd"],
    [["--preaction-deny"], "--preaction-deny"],
    [["--memory-store", "x"], "--memory-store"],
    [["--a-flag-that-comes-later"], "--a-flag-that-comes-later"],
  ])("does not drop what may hold something back: %j", async (args, flag) => {
    const shop = folder("my shop");
    const id = await save(shop, "hello");
    trust(shop, "trusted");
    const reason = await open({ id, folder: shop }, args);
    expect(reason).toContain(`This chat was started with ${flag}, and that does not go along.`);
    expect(reason).toContain(`cd "${shop}", then omega chat --session ${id}`);
    expect(takeChatRelaunch()).toBeUndefined();
  });

  it("says why it cannot, and this chat stays open", async () => {
    const shop = folder("shop");
    const id = await save(shop, "hello");
    trust(shop, "trusted");
    expect(await open({ id: "chat-deleted", folder: shop })).toBe(
      "That chat is no longer in ~/shop. This chat stays open.",
    );
    const live = registerLiveSession({
      sessionId: id,
      workspace: shop,
      surface: "fullscreen",
      env,
    });
    expect(await open({ id, folder: shop })).toBe(
      "That chat is open in another window. This chat stays open.",
    );
    live.close();
    trust(shop, "reduced");
    expect(await open({ id, folder: shop })).toBe(
      "~/shop cannot be opened any more. This chat stays open.",
    );
    expect(takeChatRelaunch()).toBeUndefined();
  });

  it("knows which flags only draw, and which may be left behind", () => {
    expect(otherFolderArgs(["--plain", "--yolo"], "chat-1")).toEqual([
      "--plain",
      "--no-onboarding",
      "--session",
      "chat-1",
    ]);
    expect(
      flagThatHoldsBack([
        "--model",
        "m",
        "--backend=x",
        "--resume",
        "--full-access",
        "--plain",
        "--tui",
      ]),
    ).toBeUndefined();
    expect(flagThatHoldsBack(["--model", "m", "--org", "acme"])).toBe("--org");
  });
});

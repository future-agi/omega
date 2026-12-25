/** A file of the chat store that cannot be read stops no erase: what can be read goes, the file is named, and nothing is called verified while it is there. */
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentSpec } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deletionLeftovers } from "./chat/deletion-leftovers.js";
import { persistTranscript, resolveSessionRecord } from "./chat/session-controls.js";
import { ChatSessionStoreV2 } from "./chat/session-store-v2.js";
import { createTrajectDbBridge, defaultTrajectDbStorePath } from "./chat/trajectdb-bridge.js";
import {
  TOOL_OUTPUT_DIRECTORY,
  toolOutputSessionDirectory,
} from "./chat/tui/tool-output-artifacts.js";
import { memoryCommand } from "./memory-command.js";
import { sessionsCommand } from "./sessions-command.js";

const AGENT: AgentSpec = { id: "chat", name: "Chat", instructions: "Chat.", model: "fixture" };
const START = process.cwd();
const canClose = process.platform !== "win32" && process.getuid?.() !== 0;
let top: string;
let folder: string;
/** The folder of the chat store. */
let root: string;
let list: string;
let notices: string[];

beforeEach(() => {
  top = realpathSync.native(mkdtempSync(path.join(tmpdir(), "omega-erase-closed-")));
  folder = path.join(top, "project");
  root = path.join(folder, ".omega", "chat-sessions.v2");
  list = path.join(root, "index.json");
  notices = [];
  mkdirSync(folder);
  mkdirSync(path.join(top, "home"), { mode: 0o700 });
  vi.stubEnv("OMEGA_HOME", path.join(top, "home"));
  for (const name of ["OMEGA_PROFILE", "OMEGA_STATE_DIR", "OMEGA_CHAT_STATE_DIR"])
    vi.stubEnv(name, undefined);
  process.chdir(folder);
});
afterEach(() => {
  process.chdir(START);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(top, { recursive: true, force: true });
});

const openStore = () =>
  new ChatSessionStoreV2(path.join(folder, ".omega", "chat-sessions.json"), {
    notify: (line) => notices.push(line),
  });

interface Chat {
  readonly project?: string;
  readonly user?: string;
  /** Its turn names no project, as one of an earlier release. */
  readonly isOlder?: boolean;
}

/** A saved chat session with one recorded turn, `words of <words>`. Its record file. */
async function chat(id: string, words: string, options: Chat = {}): Promise<string> {
  const { project = "shop", user, isOlder = false } = options;
  const store = openStore();
  const record = await resolveSessionRecord(store, AGENT, id, project, user);
  await persistTranscript(store, record.id, [{ role: "user", content: `words of ${words}` }]);
  const bridge = createTrajectDbBridge({
    ...{ workspaceRoot: folder, autoDetect: false },
    ...(user !== undefined ? { userId: user } : {}),
    ...(isOlder ? {} : { projectId: project }),
  });
  await bridge.recordTurn({
    ...{ goal: `words of ${words}`, model: "m", workspace: folder, status: "completed" },
    sessionId: id,
  });
  return path.join(root, "records", `${record.id}.json`);
}

/** The files of the project in which `words` stand. */
const holding = (words: string): string[] =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => readFileSync(file, "utf8").includes(words));

/** What each recorded turn that is left says. */
function turns(): string[] {
  const dir = path.dirname(defaultTrajectDbStorePath(process.env));
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".jsonl"))
    .flatMap((name) => readFileSync(path.join(dir, name), "utf8").split("\n"))
    .filter((line) => line !== "")
    .map((line) => (JSON.parse(line) as { goal: string }).goal.replace("words of ", ""))
    .sort();
}
const saved = async () =>
  (await openStore().list()).map((record) => record.metadata?.chatSessionId).sort();
const setAside = () => readdirSync(root).filter((name) => name.includes(".corrupt-"));

async function run(command: typeof memoryCommand, ...args: string[]) {
  let out = "";
  const write = (text: unknown) => ((out += String(text)), true);
  const spy = vi.spyOn(process.stderr, "write").mockImplementation(write);
  try {
    const io = { stdout: { write }, stdin: (async function* () {})() };
    return { code: await command(args, io), out };
  } finally {
    spy.mockRestore();
  }
}
const erase = (...args: string[]) => run(memoryCommand, "erase", "--transcripts", ...args);
const ONE = ["--sessions", "s1"];
const COMMANDS = [
  ["omega memory erase", () => erase(...ONE)],
  [
    "omega sessions rm",
    () => run(sessionsCommand as typeof memoryCommand, "rm", "s1", "--confirm"),
  ],
] as const;

describe.skipIf(!canClose)("a file of the chat store that cannot be read", () => {
  let other: string;
  beforeEach(async () => {
    await chat("s1", "Zephyr");
    other = await chat("s2", "Nougatine");
  });

  it.each(COMMANDS)(
    "the list of the chats: %s writes it anew, and no word stays",
    async (_name, remove) => {
      chmodSync(list, 0);
      const done = await remove();
      expect([done.code, setAside(), holding("Zephyr")]).toEqual([0, [], []]);
      expect(holding("Nougatine")).toEqual([list, other]);
      expect(await saved()).toEqual(["s2"]);
    },
  );

  /** With the exit status of the same erase after the repair: 1 when nothing of the chat was left. */
  it("the list of the chats: the erase says that it is written anew", async () => {
    chmodSync(list, 0);
    expect((await erase(...ONE, "--dry-run")).out).toContain(
      "index.json cannot be read: the erase writes the list of the chats anew",
    );
    expect((await erase(...ONE)).out).toMatch(
      /chat-sessions\.v2\/index\.json could not be read: the list of the chats is written anew/u,
    );
    chmodSync(list, 0);
    const body = JSON.parse((await erase("--sessions", "s2", "--json")).out);
    expect(body).toMatchObject({ sessionsVerified: 1, chatListsRenewed: [expect.any(String)] });
    expect(body).not.toHaveProperty("chatFilesUnread");
  });

  const closed: ReadonlyArray<readonly [string, () => string, number]> = [
    [
      "a list that was set aside",
      () => {
        writeFileSync(`${list}.corrupt-1`, readFileSync(list));
        return `${list}.corrupt-1`;
      },
      0,
    ],
    [
      "any other file beside it",
      () => {
        writeFileSync(path.join(root, "notes.txt"), "x");
        return path.join(root, "notes.txt");
      },
      1,
    ],
    ["another chat", () => other, 1],
    [
      "the one file of an older release",
      () => {
        writeFileSync(path.join(folder, ".omega", "chat-sessions.json"), "[]");
        return path.join(folder, ".omega", "chat-sessions.json");
      },
      1,
    ],
  ];
  describe.each(closed)("%s", (_name, make, codeAfterRepair) => {
    let file: string;
    beforeEach(() => {
      file = make();
      chmodSync(file, 0);
    });

    it("the erase takes the chat, names the file and exits with 3, and is complete after the repair", async () => {
      const preview = await erase(...ONE, "--dry-run");
      expect(preview.code).toBe(0);
      expect(preview.out).toContain(`  not in the erase: what is in `);
      expect(preview.out).toContain(`${path.basename(file)}, which cannot be read`);
      const done = await erase(...ONE);
      expect(done.code).toBe(3);
      expect(done.out).toMatch(
        /not erased here: .*, which cannot be read \(check who may read it/u,
      );
      expect(done.out).toContain(`file ${path.basename(file)}, which cannot be read`);
      expect(done.out).not.toContain("verified ✓");
      chmodSync(file, 0o600);
      expect(holding("Zephyr").filter((one) => one !== file)).toEqual([]);
      expect(await saved()).toEqual(["s2"]);
      const again = await erase(...ONE);
      expect([again.code, holding("Zephyr"), turns()]).toEqual([
        codeAfterRepair,
        [],
        ["Nougatine"],
      ]);
      expect(holding("Nougatine")).toContain(other);
    });

    it("omega sessions rm takes the chat too, and says where words can be left", async () => {
      const done = await COMMANDS[1][1]();
      expect(done.code).toBe(1);
      expect(done.out).toContain("deleted session s1 · 0/1 verified");
      expect(done.out).toMatch(/Still there: .*what is in .*, which cannot be read/u);
      expect(done.out).toContain(path.basename(file));
      chmodSync(file, 0o600);
      expect(holding("Zephyr").filter((one) => one !== file)).toEqual([]);
    });

    it("a delete in the chat names it, and a place that can be read is not named", () => {
      const left = () =>
        deletionLeftovers({
          ...{ sessionNames: [], runsErased: true, workspaceRoot: folder, env: process.env },
          recordsDir: path.join(root, "records"),
        });
      expect(left()).toEqual([expect.stringContaining(`${file}, which cannot be read`)]);
      chmodSync(file, 0o600);
      expect(left()).toEqual([]);
    });
  });

  it("--json names it in chatFilesUnread", async () => {
    chmodSync(other, 0);
    const body = JSON.parse((await erase(...ONE, "--json")).out);
    expect(body).toMatchObject({
      sessionsErased: 1,
      sessionsVerified: 0,
      chatFilesUnread: [expect.stringContaining(path.basename(other))],
    });
  });

  it("the list and another chat: the erase ends with its answer, and the other chat is there after the repair", async () => {
    for (const file of [list, other]) chmodSync(file, 0);
    const done = await erase(...ONE);
    expect(done).toMatchObject({ code: 3, out: expect.stringContaining(path.basename(other)) });
    expect(readdirSync(path.join(folder, ".omega", "erase-receipts"))).toHaveLength(1);
    chmodSync(other, 0o600);
    expect([await saved(), setAside(), holding("Zephyr")]).toEqual([["s2"], [], []]);
  });

  it("the chat's own: nothing else matches, so the erase stops and names it", async () => {
    const [own] = holding("Zephyr").filter((file) => file !== list);
    chmodSync(own!, 0);
    const done = await erase(...ONE);
    expect(done).toMatchObject({ code: 1, out: expect.stringContaining(path.basename(own!)) });
    expect(done.out).toContain("Nothing was erased");
    chmodSync(own!, 0o600);
    expect(holding("Zephyr")).toContain(own);
  });

  it("a chat that opens the store replaces a list it may not read, and sets none aside", async () => {
    chmodSync(list, 0);
    await openStore().list();
    expect(await openStore().listSessionIndexEntries()).toHaveLength(2);
    expect(setAside()).toEqual([]);
    expect(notices.join("\n")).toContain("the old index could not be read and was replaced");
  });
});

describe.skipIf(!canClose)(
  "what a chat that cannot be read shares with an erased one of its name",
  () => {
    it.each(["the list names it", "no list names it"])("stays: %s", async (how) => {
      await chat("main", "ann's", { user: "ann" });
      const bobs = await chat("main", "bob's", { user: "bob" });
      const outputs = toolOutputSessionDirectory(path.join(root, TOOL_OUTPUT_DIRECTORY), "main");
      const output = path.join(outputs, "saved.txt");
      mkdirSync(outputs, { recursive: true });
      writeFileSync(output, "a long output");
      chmodSync(bobs, 0);
      if (how !== "the list names it") rmSync(list);
      const done = await erase("--user", "ann");
      expect(done.code).toBe(3);
      expect(statSync(output).isFile()).toBe(true);
      expect(
        done.out.includes(`${path.relative(root, outputs)}, which can be of a session that cannot`),
      ).toBe(how !== "the list names it");
      expect(turns()).toEqual(["bob's"]);
      chmodSync(bobs, 0o600);
      expect(await saved()).toEqual(["main"]);
    });

    it.each(["the list names it", "no list names it"])(
      "a turn that names no project stays: %s",
      async (how) => {
        await chat("s1", "Zephyr");
        const others = await chat("s1", "older", { project: "other", isOlder: true });
        chmodSync(others, 0);
        if (how !== "the list names it") rmSync(list);
        expect((await erase("--workspace-id", "shop")).code).toBe(3);
        expect(turns()).toContain("older");
      },
    );
  },
);

describe("a list of the chats that was set aside and can be read", () => {
  let aside: string;
  beforeEach(async () => {
    await chat("s1", "Zephyr");
    await chat("s2", "Nougatine");
    aside = `${list}.corrupt-1`;
    writeFileSync(aside, readFileSync(list), { mode: 0o600 });
  });

  it.each([
    ["omega memory erase", async () => (await erase(...ONE)).code],
    [
      "a delete in the chat",
      async () => {
        const record = (await openStore().list()).find(
          (one) => one.metadata?.chatSessionId === "s1",
        );
        return (await openStore().deleteRecord(record!.id)) ? 0 : 1;
      },
    ],
  ])("%s takes the row of the chat out of it and leaves the others", async (_name, remove) => {
    expect(await remove()).toBe(0);
    expect([holding("Zephyr"), setAside()]).toEqual([[], ["index.json.corrupt-1"]]);
    expect(holding("Nougatine")).toContain(aside);
    if (process.platform !== "win32") expect(statSync(aside).mode & 0o777).toBe(0o600);
  });

  it.each(["index.json", "index.json.corrupt-1"])(
    "the erase finds a chat that only %s still names",
    async (name) => {
      const [record] = holding("Zephyr").filter((file) => file.includes("records"));
      rmSync(record!);
      if (name === "index.json") rmSync(aside);
      else rmSync(list);
      const preview = await erase(...ONE, "--dry-run");
      expect([preview.code, holding("Zephyr")]).toEqual([0, [path.join(root, name)]]);
      expect(preview.out).toContain("chat session s1 · 0 turns");
      expect([(await erase(...ONE)).code, holding("Zephyr")]).toEqual([0, []]);
      expect(await saved()).toEqual(["s2"]);
    },
  );

  it("a damaged one that names the chat is named by its own name", async () => {
    writeFileSync(aside, `${readFileSync(aside, "utf8")}}`);
    const done = await erase(...ONE);
    expect(done).toMatchObject({
      code: 3,
      out: expect.stringMatching(
        /held by file index\.json\.corrupt-1 \(a damaged list .*: delete it\)/u,
      ),
    });
    expect(holding("Zephyr")).toEqual([aside]);
    const removed = await run(sessionsCommand as typeof memoryCommand, "rm", "s2", "--confirm");
    expect(removed).toMatchObject({
      code: 1,
      out: expect.stringMatching(/Held by file index.*delete it/u),
    });
  });

  it("a damaged list in use is written anew by the erase, without the words", async () => {
    renameSync(aside, list);
    writeFileSync(list, `${readFileSync(list, "utf8")}}`);
    expect([(await erase(...ONE)).code, holding("Zephyr"), setAside()]).toEqual([0, [], []]);
    expect(await saved()).toEqual(["s2"]);
  });
});

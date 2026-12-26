// What `omega memory erase` and `/delete` say about the words of an erased chat that stay in local files: the records of past
// turns and the prompt history. Evidence class: deterministic fixtures through the public CLI entries (chatCommand,
// memoryCommand) with a scripted model, in temp folders. No network. Synthetic data only.
import {
  appendFileSync,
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
import type { ModelProvider, ModelResponse, ModelStreamEvent } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "./chat-command.js";
import { chatWordsLeftText, findChatWordsLeft, markErasedTurns } from "./chat-words-left.js";
import { createTrajectDbBridge } from "./chat/trajectdb-bridge.js";
import {
  fileComposerDraftStore,
  tuiComposerDraftFilePath,
} from "./chat/tui/composer-draft-store.js";
import { fileTuiInputHistoryStore } from "./chat/tui/input-history-store.js";
import { memoryCommand } from "./memory-command.js";

const DOCS = "(docs: https://docs.futureagi.com/docs/omega/how-to/memory/erase-a-users-data)";
const TYPED = "the blue pangolin sleeps in bay twelve";
const BY_HAND =
  "To remove them, close every omega chat, then delete their lines from the file by hand: ";
const OF_TURNS = 'a past turn has the "sessionId" and the "workspace" (folder) of its chat';
const NOT_RECALLED =
  "No chat recalls the past turns of these chats in these files any more. A chat with a --memory-store of its own has its past turns beside that file: erase again with --store for it.";
const OF_PROMPTS = 'a typed prompt has its "text" and, mostly, its time ("at")';

/** While `file` is set, a file whose name begins with it cannot be appended to, also not by root. */
const readOnly = vi.hoisted(() => ({ file: "" }));
vi.mock("node:fs", async (load) => {
  const real = await load<typeof import("node:fs")>();
  return {
    ...real,
    appendFileSync: (...args: Parameters<typeof real.appendFileSync>): void => {
      if (readOnly.file !== "" && path.basename(String(args[0])).startsWith(readOnly.file))
        throw Object.assign(new Error("read-only file system"), { code: "EROFS" });
      real.appendFileSync(...args);
    },
  };
});

let root = "",
  shop = "",
  omega = "",
  turns = "",
  prompts = "";
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-words-left-")));
  shop = path.join(root, "shop");
  omega = path.join(root, "omega-home");
  turns = path.join(omega, "trajectories", "trajectories.jsonl");
  prompts = path.join(omega, "chat-input-history.jsonl");
  for (const folder of [shop, omega, path.join(root, "home")]) mkdirSync(folder);
  const home = path.join(root, "home");
  for (const [name, value] of Object.entries({
    HOME: home,
    USERPROFILE: home,
    OMEGA_HOME: omega,
    OMEGA_BRAIN_DIR: path.join(root, "brain"),
    OMEGA_NO_UPDATE_CHECK: "1",
    OMEGA_NO_SLEEP_INHIBITOR: "1",
    OMEGA_TRAJECTDB_AUTODETECT: "0",
    OMEGA_TRAJECTDB_URL: undefined,
    TRAJECTDB_URL: undefined,
  }))
    vi.stubEnv(name, value);
});
afterEach(() => {
  readOnly.file = "";
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const model: ModelProvider = {
  id: "fixture",
  supports: ["text"],
  generate: async (): Promise<ModelResponse> => ({ content: "Noted." }),
  async *stream(): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.completed", response: { content: "Noted." } };
  },
} as unknown as ModelProvider;

/** A line chat in the project folder with its own files, and what it showed. */
async function chat(lines: readonly string[], ...args: string[]): Promise<string> {
  let text = "";
  await chatCommand(["--no-tui", "--model", model.id, "--project", "shop", ...args], {
    stdout: { write: (chunk: string) => ((text += chunk), true) },
    stdin: (async function* () {
      yield* lines;
    })(),
    isTty: false,
    color: false,
    env: process.env,
    workspace: shop,
    provider: model,
  });
  return text;
}

async function erase(...args: string[]): Promise<{ code: number; lines: string[]; text: string }> {
  let text = "";
  const at = (name: string): string => path.join(shop, ".omega", name);
  const code = await memoryCommand(
    [
      "erase",
      ...args,
      ...(args.includes("--store") ? [] : ["--store", at("chat-memory.json")]),
      "--receipt-dir",
      at("erase-receipts"),
      ...(args.includes("--transcripts") ? ["--session-store", at("chat-sessions.json")] : []),
    ],
    {
      stdout: { write: (chunk: string) => (text += chunk) },
      stdin: (async function* () {})(),
    },
  );
  return { code, lines: text.trimEnd().split("\n"), text };
}
const PROJECT = ["--workspace-id", "shop", "--blocks", "--transcripts"];
const rows = (): Record<string, unknown>[] =>
  readFileSync(turns, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
const rewrite = (change: (row: Record<string, unknown>) => Record<string, unknown>): void =>
  writeFileSync(
    turns,
    rows()
      .map((row) => `${JSON.stringify(change(row))}\n`)
      .join(""),
  );

/** The past turns that a new chat in the project folder gets for the typed text, of this user or of nobody. */
async function recalled(userId?: string): Promise<string[]> {
  const bridge = createTrajectDbBridge({
    ...{ workspaceRoot: shop, env: process.env, autoDetect: false },
    ...(userId !== undefined ? { userId } : {}),
  });
  const { hits } = await bridge.recallForPrompt(TYPED);
  return hits.map(({ record }) => record.goal).sort();
}
/** A past turn of a tool that ran, which a chat recalls. */
async function past(sessionId: string, goal: string, userId?: string): Promise<void> {
  const bridge = createTrajectDbBridge({
    ...{ workspaceRoot: shop, env: process.env, autoDetect: false },
    ...(userId !== undefined ? { userId } : {}),
  });
  const turn = { workspace: shop, goal: `${TYPED} ${goal}`, model: "fixture", sessionId };
  await bridge.recordTurn({ ...turn, toolsUsed: ["shell"], status: "completed" });
}
const named = (...goals: string[]): string[] => goals.map((goal) => `${TYPED} ${goal}`);

describe("the past turns of an erased chat", () => {
  it("are not recalled after a project erase; those of another chat are", async () => {
    await chat([TYPED], "--session", "s1");
    await past("s1", "one");
    await past("s2", "two");
    expect(await recalled()).toEqual(expect.arrayContaining(named("one", "two")));
    const { code, text } = await erase(...PROJECT, "--json");
    const counts = { trajectoriesLeft: 2, pastTurnsMarked: 2 };
    expect([code, JSON.parse(text)]).toEqual([0, expect.objectContaining(counts)]);
    expect(text).not.toContain("pastTurnsNotMarked");
    expect(await recalled()).toEqual(named("two"));
  }, 60_000);

  it("are all of the user with --user, also of chats without a saved session, and none of another user", async () => {
    await chat(["/remember the door is blue"], "--session", "s1", "--user", "dana");
    await past("s1", "one", "dana");
    await past("s9", "nine", "dana");
    await past("s1", "lee", "lee");
    await past("s1", "nobody");
    expect((await erase("--user", "dana")).code).toBe(0);
    expect(await recalled("dana")).toEqual([]);
    expect(await recalled("lee")).toEqual(named("lee"));
    expect(await recalled()).toEqual(named("nobody"));
    await past("s1", "later", "dana");
    expect(await recalled("dana")).toEqual(named("later"));
  }, 60_000);

  it("are found by the same --user again when nothing else is left, and a dry run marks none", async () => {
    await past("s1", "one", "dana");
    const dry = await erase("--user", "dana", "--dry-run", "--json");
    expect([dry.code, dry.text]).toEqual([1, expect.not.stringContaining("Not erased here")]);
    expect(await recalled("dana")).toEqual(named("one"));
    const { code, text } = await erase("--user", "dana", "--json");
    const { cause } = (JSON.parse(text) as { refusal: { cause: string } }).refusal;
    expect([code, cause]).toEqual([
      1,
      expect.stringMatching(
        /^0 records erased: no record in .+ matches \(.*dana\)\. Not erased here: the records of past turns in .+dana-[0-9a-f]{8}\.jsonl\. To remove them, /u,
      ),
    ]);
    expect(cause).toContain(
      "No chat recalls the past turns of this user in these files any more, in any project. A chat with a --memory-store of its own has",
    );
    expect(await recalled("dana")).toEqual([]);
    expect((await erase("--user", "lee", "--json")).text).not.toContain("Not erased here");
  }, 60_000);

  it("beside a memory file that was not erased stay, and the answer does not promise for them", async () => {
    const own = path.join(root, "own", "memory.json");
    const args = ["--session", "s1", "--user", "dana"];
    await chat(["/remember the door is blue"], ...args);
    await past("s1", "one", "dana");
    await chat([TYPED], ...args, "--memory-store", own);
    const beside = path.join(root, "own", "trajectories.jsonl");
    const before = readFileSync(beside, "utf8");
    const { text } = await erase("--user", "dana");
    expect(await recalled("dana")).toEqual([]);
    expect(readFileSync(beside, "utf8")).toBe(before);
    expect(text).not.toContain(beside);
    expect(text).toContain("in these files any more, in any project. A chat with a --memory-store");
    await erase("--user", "dana", "--store", own);
    expect(readFileSync(beside, "utf8")).toContain("deletedChat");
  }, 60_000);

  it("in a file that cannot be read are named, also when nothing else is left", async () => {
    mkdirSync(turns, { recursive: true });
    expect((await erase("--user", "dana", "--json")).text).toContain(
      "Not erased here: any records of past turns in",
    );
  }, 60_000);

  it("of a user with a long name are told from those of another one, and older ones may be of both", async () => {
    const [anna, bert] = ["anna", "bert"].map((name) => `${"team-".repeat(23)}dept.${name}`);
    await past("s1", "of anna", anna);
    await past("s1", "of bert", bert);
    const files = readdirSync(path.join(omega, "trajectories", "users"));
    expect(files).toHaveLength(2);
    const { text } = await erase("--user", anna!, "--json");
    expect(text).toContain("Not erased here: the records of past turns in");
    expect(await recalled(anna)).toEqual([]);
    expect(await recalled(bert)).toEqual(named("of bert"));
  }, 60_000);

  it("are not told by a chosen name alone when the folder of the saved sessions is not known", async () => {
    const one = "chat-11111111-2222-4333-8444-555555555555";
    await past("main", "of the main chat here");
    await past(one, "of the chat elsewhere");
    const erased = (sessionId: string) => ({
      ...{ sessions: [{ sessionId }], typed: [], env: process.env, files: [] },
      workspaceRoot: undefined,
    });
    expect(markErasedTurns(erased("main"))).toEqual({ marked: 0 });
    expect(findChatWordsLeft(erased("main"))).toMatchObject({ turns: 0, unclearTurns: 1 });
    expect(markErasedTurns(erased(one))).toEqual({ marked: 1 });
    expect(findChatWordsLeft(erased(one))).toMatchObject({ turns: 1, unclearTurns: 0 });
    expect(await recalled()).toEqual(named("of the main chat here"));
  }, 60_000);

  it("are recalled as before after an erase that keeps to one org", async () => {
    await past("s1", "one", "dana");
    const { text } = await erase("--user", "dana", "--org-id", "acme", "--json");
    expect(text).toContain("Not erased here: the records of past turns in");
    expect(text).not.toContain("No chat recalls");
    expect(await recalled("dana")).toEqual(named("one"));
  }, 60_000);

  it("are marked once, however often they are erased", async () => {
    await past("s1", "one", "dana");
    for (const _ of [1, 2, 3]) await erase("--user", "dana");
    const folder = path.join(omega, "trajectories", "users");
    const text = readFileSync(path.join(folder, readdirSync(folder)[0]!), "utf8");
    expect(text.split("deletedChat")).toHaveLength(2);
  }, 60_000);

  it("are said to be recalled still when their file cannot be written", async () => {
    await past("s1", "one", "dana");
    await chat(["/remember the door is blue"], "--session", "s1", "--user", "dana");
    readOnly.file = "dana-";
    const answer = await erase("--user", "dana", "--json");
    expect(JSON.parse(answer.text)).toEqual(
      expect.objectContaining({ pastTurnsNotMarked: "EROFS" }),
    );
    expect((await erase("--user", "dana")).code).toBe(1); // the refusal goes to stderr
    const { text } = await erase("--user", "dana", "--json");
    expect(text).toContain(
      "The records of past turns could not be marked (EROFS), so a new chat can still recall them until you delete them.",
    );
    expect(await recalled("dana")).toEqual(expect.arrayContaining(named("one")));
  }, 60_000);
});

describe("the words of an erased chat that stay in local files", () => {
  it("a project erase names the past turns and the typed prompts, says how to remove them, and removes nothing from both files", async () => {
    await chat([TYPED], "--session", "s1");
    const history = fileTuiInputHistoryStore(prompts);
    for (const text of ["!echo a shell line", TYPED]) history.append(text);
    const before = [turns, prompts].map((file) => readFileSync(file, "utf8"));
    const result = await erase(...PROJECT);
    expect(result.code).toBe(0);
    expect(result.lines.at(-1)).toBe(
      `not erased here: the records of past turns in ${turns} and the typed prompts in ${prompts} (other lines there may be of these chats too: the file names no chat). ${BY_HAND}${OF_TURNS}; ${OF_PROMPTS}. ${NOT_RECALLED} ${DOCS}`,
    );
    expect(result.text).not.toContain("pangolin");
    expect(readFileSync(prompts, "utf8")).toBe(before[1]);
    const after = readFileSync(turns, "utf8");
    expect(after.startsWith(before[0]!)).toBe(true);
    expect(JSON.parse(after.slice(before[0]!.length))).toEqual({
      deletedChat: { sessionId: "s1", workspace: shop, at: expect.any(String) },
    });
  }, 60_000);

  it("--json has them in added fields", async () => {
    await chat([TYPED, "and a second turn"], "--session", "s1");
    fileTuiInputHistoryStore(prompts).append(TYPED);
    const { code, text } = await erase(...PROJECT, "--json");
    expect([code, JSON.parse(text)]).toEqual([
      0,
      expect.objectContaining({
        sessionsErased: 1,
        sessionsVerified: 1,
        trajectoriesLeft: 2,
        trajectoriesLeftIn: [turns],
        promptsLeft: 1,
        promptsLeftIn: prompts,
      }),
    ]);
  }, 60_000);

  it("with their lines removed as the answer says, nothing is named and no field is added", async () => {
    writeFileSync(
      prompts,
      `${JSON.stringify({ at: "2026-01-02T03:04:05.000Z", text: "something else" })}\n`,
    ); // before the chat began
    await chat([TYPED], "--session", "s1");
    await chat(["of another chat"], "--session", "s2");
    writeFileSync(
      turns,
      rows()
        .filter(({ sessionId }) => sessionId !== "s1")
        .map((row) => `${JSON.stringify(row)}\n`)
        .join(""),
    );
    for (const text of ["/exit", "/delete --all confirm"])
      fileTuiInputHistoryStore(prompts).append(text);
    const result = await erase("--sessions", "s1", "--blocks", "--transcripts");
    // Only the chosen chat was erased: what the project remembers for all of them stays, and the line says so.
    expect([result.code, result.lines.at(-1)]).toEqual([
      0,
      `not erased here: what the project remembers for all its chats, with the same words in its other chats (--workspace-id <project> without --sessions erases that too) ${DOCS}`,
    ]);
    expect(result.text).not.toContain("by hand");
    const { text } = await erase("--sessions", "s2", "--blocks", "--transcripts", "--json");
    expect(
      Object.keys(JSON.parse(text) as object).filter((key) => /traject|prompt/iu.test(key)),
    ).toEqual(["trajectoriesLeft", "trajectoriesLeftIn"]);
  }, 60_000);

  it("a turn of the same session name in another folder is named as one that may be of the chat", async () => {
    await chat([TYPED], "--session", "s1");
    rewrite((row) => ({ ...row, workspace: path.join(root, "bakery") }));
    const { code, lines } = await erase(...PROJECT);
    expect([code, lines.at(-1)]).toEqual([
      0,
      `not erased here: records of past turns in ${turns} that may be of these chats (they name another folder, no session or user, or a name that is masked or cut). ${BY_HAND}${OF_TURNS}. ${DOCS}`,
    ]);
  }, 60_000);

  it("a turn of another user or another session is not named", async () => {
    await chat([TYPED], "--session", "s1");
    const [mine] = rows();
    writeFileSync(
      turns,
      [
        { ...mine, userId: "lee" },
        { ...mine, sessionId: "s2" },
      ]
        .map((row) => `${JSON.stringify(row)}\n`)
        .join(""),
    );
    expect((await erase(...PROJECT)).lines.at(-1)).toBe("not erased here: nothing");
  }, 60_000);

  it("--user names the user's own file with the other things that stay", async () => {
    await chat([TYPED], "--session", "s1", "--user", "dana");
    const { code, lines } = await erase("--user", "dana");
    expect([code, lines.at(-1)]).toEqual([
      0,
      expect.stringMatching(
        /^not erased here: memory blocks, chat transcripts and the records of past turns in .+dana-[0-9a-f]{8}\.jsonl\. To remove them, .+ a past turn has the "userId" of its user, and the "sessionId" and .+ \(docs: /u,
      ),
    ]);
  }, 60_000);

  it("says so when it cannot tell: a file or the settings that cannot be read, and a server that is set", async () => {
    await chat([TYPED], "--session", "s1");
    rmSync(turns);
    mkdirSync(turns);
    mkdirSync(prompts);
    writeFileSync(path.join(omega, "config.json"), "{");
    vi.stubEnv("OMEGA_TRAJECTDB_URL", "http://127.0.0.1:9/private/path");
    const { code, lines, text } = await erase(...PROJECT);
    expect(code).toBe(0);
    expect(lines.at(-1)).toMatch(
      /^not erased here: any records of past turns in .+trajectories\.jsonl that cannot be read \(not a file\), any typed prompts in .+chat-input-history\.jsonl that cannot be read \(not a file\), any records of past turns in a file that .+config\.json names, which cannot be read and the TrajectDB server at http:\/\/127\.0\.0\.1:9 \(copies may be there\)\. Repair a file that cannot be read, and look into it yourself\. Only whoever runs such a server can remove copies from it\. \(docs: /u,
    );
    expect(text).not.toContain("by hand");
  }, 60_000);

  it.skipIf(process.platform === "win32")(
    "does not read a link to something that is no file, and names it",
    async () => {
      await chat([TYPED], "--session", "s1");
      rmSync(turns);
      // Read, this one would be empty and nothing would be named; /dev/zero would never end.
      symlinkSync("/dev/null", path.join(shop, ".omega", "trajectories.jsonl"));
      symlinkSync("/dev/null", path.join(omega, "config.json"));
      const { code, lines } = await erase(...PROJECT);
      expect([code, lines.at(-1)]).toEqual([
        0,
        `not erased here: any records of past turns in /dev/null that cannot be read (not a file) and any records of past turns in a file that ${path.join(omega, "config.json")} names, which cannot be read. Repair a file that cannot be read, and look into it yourself. ${DOCS}`,
      ]);
    },
    60_000,
  );

  it.each(["at the top", "under chat"])(
    "takes the file and the server from the user's own settings (%s), and none from the project's",
    async (place) => {
      const own = path.join(root, "own.jsonl"),
        other = path.join(root, "other.jsonl"),
        settings = {
          trajectdb: { storePath: own, url: "http://127.0.0.1:9/a", autoDetect: false },
        };
      writeFileSync(
        path.join(omega, "config.json"),
        JSON.stringify(place === "under chat" ? { chat: settings } : settings),
      );
      await chat([TYPED], "--session", "s1");
      writeFileSync(other, readFileSync(own, "utf8"));
      writeFileSync(
        path.join(shop, ".omega", "config.json"),
        JSON.stringify({ trajectdb: { storePath: other, url: "http://127.0.0.1:8/b" } }),
      );
      expect((await erase(...PROJECT)).lines.at(-1)).toBe(
        `not erased here: the records of past turns in ${own} and the TrajectDB server at http://127.0.0.1:9 (copies may be there). ${BY_HAND}${OF_TURNS}. Only whoever runs such a server can remove copies from it. ${NOT_RECALLED} ${DOCS}`,
      );
    },
    60_000,
  );

  it("names a server the chat found by itself when it answers or got a record, and not one that it only looked for", async () => {
    vi.stubEnv("OMEGA_TRAJECTDB_AUTODETECT", undefined);
    let isUp = false;
    const bridge = createTrajectDbBridge({
      workspaceRoot: shop,
      env: process.env,
      transport: {
        health: async () => isUp,
        ingest: async () => {
          if (!isUp) throw new Error("gone");
        },
        searchHybrid: async () => [],
      },
    });
    const record = () =>
      bridge.recordTurn({
        workspace: shop,
        goal: TYPED,
        model: "fixture",
        status: "completed",
        sessionId: "s1",
      });
    const named = () =>
      chatWordsLeftText(
        findChatWordsLeft({
          sessions: [{ sessionId: "s1", since: new Date().toISOString() }],
          typed: [],
          workspaceRoot: shop,
          env: process.env,
          files: [],
          servers: () => bridge.servers?.() ?? [],
        }),
        (file) => file,
      );
    await bridge.warmupAutoDetect();
    await record();
    expect(bridge.getStatus().url).toBe("http://127.0.0.1:8090"); // it looked there and nothing answered
    expect(named()).toBe(`the records of past turns in ${turns}. ${BY_HAND}${OF_TURNS}.`);
    const withServer = `the records of past turns in ${turns} and the TrajectDB server at http://127.0.0.1:8090 (copies may be there). ${BY_HAND}${OF_TURNS}. Only whoever runs such a server can remove copies from it.`;
    isUp = true;
    await bridge.warmupAutoDetect();
    expect(named()).toBe(withServer); // an earlier chat can have sent it records
    await record();
    isUp = false;
    await record();
    expect(bridge.getStatus().connected).toBe(false);
    expect(named()).toBe(withServer);
  });

  it("answers also when the look itself fails, and names what it could not look into", () => {
    const left = findChatWordsLeft({
      sessions: [{ sessionId: "s1" }],
      typed: [undefined as unknown as string],
      workspaceRoot: shop,
      env: process.env,
      files: [],
    });
    expect(chatWordsLeftText(left, (file) => file)).toBe(
      `any records of past turns in ${turns} that cannot be read (unknown) and any typed prompts in ${prompts} that cannot be read (unknown). Repair a file that cannot be read, and look into it yourself.`,
    );
  });

  it("says so for a damaged line, which can hold anything", async () => {
    await chat([TYPED], "--session", "s1");
    fileTuiInputHistoryStore(prompts).append("something else");
    for (const file of [turns, prompts])
      writeFileSync(file, `${readFileSync(file, "utf8").slice(0, -12)}\n`);
    expect((await erase(...PROJECT)).lines.at(-1)).toBe(
      `not erased here: any records of past turns in ${turns} that cannot be read (damaged line) and any typed prompts in ${prompts} that cannot be read (damaged line). Repair a file that cannot be read, and look into it yourself. ${DOCS}`,
    );
  }, 60_000);

  it("finds a prompt that the saved chat goes on after, and leaves a short one that is only a part of it", async () => {
    await chat([`${TYPED} @notes.txt and more`], "--session", "s1");
    rmSync(turns);
    const history = fileTuiInputHistoryStore(prompts);
    for (const text of ["the", TYPED]) history.append(text);
    const { text } = await erase(...PROJECT, "--json");
    expect(JSON.parse(text)).toEqual(
      expect.objectContaining({ promptsLeft: 1, promptsLeftIn: prompts }),
    );
  }, 60_000);

  it("names the input history for a line typed after the chat began that the saved chat does not have", async () => {
    await chat([TYPED], "--session", "s1");
    rmSync(turns);
    fileTuiInputHistoryStore(prompts).append("!echo a shell line");
    const may = `typed prompts in ${prompts} that may be of these chats (the file names no chat). ${BY_HAND}${OF_PROMPTS}.`;
    expect((await erase(...PROJECT)).lines.at(-1)).toBe(`not erased here: ${may} ${DOCS}`);
    const aged = readFileSync(prompts, "utf8").replace(
      /"at":"[^"]+"/u,
      `"at":"${new Date(Date.now() - 120_000).toISOString()}"`,
    );
    writeFileSync(prompts, aged);
    expect(await chat(["/delete confirm"], "--session", "s2")).not.toContain("Not deleted:"); // it began after that line
    writeFileSync(prompts, '{"text":"/Users/ana/patients.csv"}\n'); // a path, and a line without its time
    expect(await chat(["/delete confirm"], "--session", "s3")).toContain(`  Not deleted: ${may}\n`);
    const json = JSON.parse((await erase(...PROJECT, "--json")).text) as object;
    expect(json).toEqual(expect.objectContaining({ promptsUnclear: 1, promptsLeftIn: prompts }));
    expect(json).not.toHaveProperty("promptsLeft");
  }, 60_000);

  /** A line as an earlier version stored it, also one with a key. */
  const asBefore = (text: string): void => {
    mkdirSync(path.dirname(prompts), { recursive: true });
    appendFileSync(prompts, `${JSON.stringify({ at: new Date().toISOString(), text })}\n`);
  };

  it.each([
    ["looks like one", ["sk", "proj", "a1B2".repeat(12)].join("-")],
    ["is in a variable", "zebrafinch 42 door"],
  ])(
    "finds a prompt with a secret that %s, which the saved chat has masked",
    async (_, secret) => {
      vi.stubEnv("SHOP_DOOR_API_KEY", secret);
      const prompt = `please open bay twelve with ${secret} for dana`;
      await chat([prompt], "--session", "s1");
      rmSync(turns);
      vi.stubEnv("SHOP_DOOR_API_KEY", undefined);
      asBefore(prompt);
      const { text } = await erase(...PROJECT, "--json");
      expect(JSON.parse(text)).toEqual(
        expect.objectContaining({ promptsLeft: 1, promptsLeftIn: prompts }),
      );
      expect(text).not.toContain(secret);
    },
    60_000,
  );

  it("answers soon also with many chats, records and lines", () => {
    const names = Array.from({ length: 400 }, (_, at) => `chat ${at}`),
      at = new Date().toISOString();
    mkdirSync(path.dirname(turns), { recursive: true });
    writeFileSync(
      turns,
      Array.from(
        { length: 40_000 },
        (_, row) =>
          `${JSON.stringify({ id: `t${row}`, workspace: shop, goal: `${TYPED} number ${row} ${"and more words ".repeat(20)}`, sessionId: names[row % 400] })}\n`,
      ).join(""),
    );
    writeFileSync(
      prompts,
      Array.from(
        { length: 1000 },
        (_, row) =>
          `${JSON.stringify({ at, text: `${TYPED} line ${row} ${"with other words ".repeat(150)}` })}\n`,
      ).join(""),
    );
    const typed = Array.from(
      { length: 5000 },
      (_, row) => `${TYPED} saved ${row} ${"and more words ".repeat(20)}`,
    );
    const start = performance.now();
    const left = findChatWordsLeft({
      sessions: names.map((sessionId) => ({ sessionId, since: at })),
      typed,
      remembered: typed.map((text) => `fact: ${text}`),
      workspaceRoot: shop,
      env: process.env,
      files: [],
    });
    expect([left.turns, left.prompts, left.unclearPrompts]).toEqual([40_000, 0, 1000]);
    expect(performance.now() - start).toBeLessThan(20_000); // about a second; hours when each is compared with each
  }, 60_000);

  it("does not take a line for a prompt of the chat because both have some secret in them", async () => {
    const key = (body: string): string => ["sk", "proj", body.repeat(12)].join("-");
    await chat(
      [key("a1B2"), `use ${key("a1B2")}`, `use ${key("a1B2")} for this file`],
      "--session",
      "s1",
    );
    rmSync(turns);
    for (const text of [
      key("c3D4"),
      `use ${key("c3D4")}`,
      `and now a line of words with ${key("c3D4")}`,
      "please use tabs for this file too",
    ])
      asBefore(text);
    const json = JSON.parse((await erase(...PROJECT, "--json")).text) as object;
    expect(json).toEqual(expect.objectContaining({ promptsUnclear: 4 }));
    expect(json).not.toHaveProperty("promptsLeft");
  }, 60_000);

  it("an erase of memory records alone does not look at past turns, and names a prompt that holds one of them", async () => {
    await chat([TYPED], "--session", "s1");
    await memoryCommand(
      [
        "put",
        "--content",
        "Rosa parks in bay nine",
        "--workspace-id",
        "garden",
        "--importance",
        "0.5",
        "--store",
        path.join(shop, ".omega", "chat-memory.json"),
      ],
      { stdout: { write: () => true }, stdin: (async function* () {})() },
    );
    vi.stubEnv("OMEGA_TRAJECTDB_URL", "http://127.0.0.1:9");
    expect((await erase("--workspace-id", "garden", "--dry-run")).code).toBe(0);
    fileTuiInputHistoryStore(prompts).append("/remember Rosa parks in bay nine");
    expect((await erase("--workspace-id", "garden")).lines.at(-1)).toBe(
      `not erased here: memory blocks, chat transcripts and the typed prompts in ${prompts}. ${BY_HAND}${OF_PROMPTS}. ${DOCS}`,
    );
    await memoryCommand(
      [
        "put",
        "--content",
        `They asked: ${TYPED}; and it was noted`,
        "--workspace-id",
        "orchard",
        "--importance",
        "0.5",
        "--store",
        path.join(shop, ".omega", "chat-memory.json"),
      ],
      { stdout: { write: () => true }, stdin: (async function* () {})() },
    );
    fileTuiInputHistoryStore(prompts).append(TYPED);
    expect(JSON.parse((await erase("--workspace-id", "orchard", "--json")).text)).toEqual(
      expect.objectContaining({ promptsLeft: 1, promptsLeftIn: prompts }),
    );
  }, 60_000);

  it("names the file of a message that was typed in the chat and not sent, and not that of another chat", async () => {
    await chat([TYPED], "--session", "s1");
    rmSync(turns);
    const drafts = fileComposerDraftStore(process.env);
    for (const session of ["s1", "s2"]) drafts.save(session, { text: TYPED, pastes: [] });
    drafts.save("s0", { text: " ", pastes: [] });
    await chat([], "--session", "s0");
    const file = tuiComposerDraftFilePath("s1", process.env);
    expect((await erase(...PROJECT)).lines.at(-1)).toBe(
      `not erased here: what was typed and not sent, in ${file}. What was not sent is in a file of its own, one for all chats of the same name: delete that file. ${DOCS}`,
    );
    expect(readFileSync(file, "utf8")).toContain("pangolin");
    await chat([TYPED], "--session", "s2");
    rmSync(turns);
    expect(JSON.parse((await erase(...PROJECT, "--json")).text)).toEqual(
      expect.objectContaining({ draftsLeftIn: [tuiComposerDraftFilePath("s2", process.env)] }),
    );
  }, 60_000);

  it("a session name that a record has masked counts as one that may be of the chat", async () => {
    await chat([TYPED], "--session", ["sk", "proj", "a1B2".repeat(12)].join("-"));
    expect((await erase(...PROJECT)).lines.at(-1)).toContain("that may be of these chats");
  }, 60_000);

  it("/delete names them in one line and in --json, and stays ok", async () => {
    const text = await chat([TYPED, "/delete confirm"], "--session", "s1");
    expect(text).toContain(
      `  Not deleted: the records of past turns in ${turns}. ${BY_HAND}${OF_TURNS}.\n`,
    );
    const json = await chat([TYPED, "/delete confirm --json"], "--session", "s2");
    expect(JSON.parse(json.split("\n").find((line) => line.startsWith('{"delete"'))!)).toEqual({
      delete: expect.objectContaining({
        ok: true,
        transcriptCleared: true,
        trajectoriesLeft: 1,
        trajectoriesLeftIn: [turns],
      }),
    });
    fileComposerDraftStore(process.env).save("s3", { text: "/delete confirm", pastes: [] }); // as the full-screen chat has it while the command runs
    const none = await chat(["/delete confirm"], "--session", "s3");
    expect(none).not.toContain("Not deleted:");
  }, 60_000);

  it("/delete names them after the saved traces of the chat that it could not remove", async () => {
    const index = path.join(shop, ".omega", "chat-sessions.v2", "search-index.json");
    mkdirSync(path.join(index, "in-the-way"), { recursive: true });
    const text = await chat([TYPED, "/delete confirm"], "--session", "s1");
    const places = [
      "  The search index of the saved chats could not be removed (",
      `  Not deleted: the records of past turns in ${turns}. ${BY_HAND}${OF_TURNS}.\n`,
    ].map((line) => text.split(line).length - 1);
    expect(places).toEqual([1, 1]);
    expect(text.indexOf("The search index")).toBeLessThan(text.indexOf("Not deleted:"));
    const json = await chat([TYPED, "/delete confirm --json"], "--session", "s2");
    expect(JSON.parse(json.split("\n").find((line) => line.startsWith('{"delete"'))!)).toEqual({
      delete: expect.objectContaining({
        ok: false,
        transcriptCleared: true,
        searchIndexNotRemoved: expect.any(String),
        trajectoriesLeft: 1,
        trajectoriesLeftIn: [turns],
      }),
    });
  }, 60_000);
});

/** The places where the chats of one folder can be saved, and the records of their past turns: `omega memory erase --transcripts` looks in each, or says which it did not. */
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentSpec } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { persistTranscript, resolveSessionRecord } from "./chat/session-controls.js";
import { ChatSessionStoreV2 } from "./chat/session-store-v2.js";
import { resolveChatStateDirectory } from "./chat/state-directory.js";
import { createTrajectDbBridge, defaultTrajectDbStorePath } from "./chat/trajectdb-bridge.js";
import { memoryCommand } from "./memory-command.js";

const AGENT: AgentSpec = { id: "chat", name: "Chat", instructions: "Chat.", model: "fixture" };
const START = process.cwd();
const OWN = path.join(".omega", "chat-sessions.json");
let top: string;
let home: string;
let folder: string;
/** The root that `OMEGA_STATE_DIR` or `chat.stateDir` names, and the chat store of `folder` in it. */
let root: string;
let inState: string;

beforeEach(() => {
  top = realpathSync.native(mkdtempSync(path.join(tmpdir(), "omega-erase-places-")));
  [home, folder, root] = ["home", "project", "state"].map((name) => path.join(top, name)) as [
    string,
    string,
    string,
  ];
  for (const one of [folder, root]) mkdirSync(one);
  mkdirSync(home, { mode: 0o700 });
  vi.stubEnv("OMEGA_HOME", home);
  for (const name of ["OMEGA_PROFILE", "OMEGA_STATE_DIR", "OMEGA_CHAT_STATE_DIR"])
    vi.stubEnv(name, undefined);
  inState = path.join(
    resolveChatStateDirectory(folder, { OMEGA_STATE_DIR: root }),
    "chat-sessions.json",
  );
  process.chdir(folder);
});
afterEach(async () => {
  process.chdir(START);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(top, { recursive: true, force: true });
});

interface Chat {
  readonly store?: string;
  readonly project?: string;
  readonly user?: string;
  /** The project its turn names, or null for a turn of an earlier version, which names none. */
  readonly names?: string | null;
}

/** A saved chat session with one recorded turn, `words of <words>`. */
async function chat(id: string, words: string, options: Chat = {}): Promise<void> {
  const { store = OWN, project = "shop", user, names = project } = options;
  const saved = new ChatSessionStoreV2(path.resolve(folder, store), { notify: () => undefined });
  const record = await resolveSessionRecord(saved, AGENT, id, project, user);
  await persistTranscript(saved, record.id, [{ role: "user", content: `words of ${words}` }]);
  const bridge = createTrajectDbBridge({
    ...{ workspaceRoot: folder, autoDetect: false },
    ...(user !== undefined ? { userId: user } : {}),
    ...(names !== null ? { projectId: names } : {}),
  });
  await bridge.recordTurn({
    ...{ goal: `words of ${words}`, model: "m", workspace: folder, status: "completed" },
    sessionId: id,
  });
}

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

/** The names of the sessions saved in `store`. */
async function saved(store: string): Promise<unknown[]> {
  const file = path.resolve(folder, store);
  const records = await new ChatSessionStoreV2(file, { notify: () => undefined }).list();
  return records.map((record) => record.metadata?.chatSessionId).sort();
}

async function run(...args: string[]) {
  let out = "";
  let err = "";
  const spy = vi
    .spyOn(process.stderr, "write")
    .mockImplementation((text) => ((err += String(text)), true));
  try {
    const code = await memoryCommand(["erase", ...args], {
      stdout: { write: (text: string) => (out += text) },
      stdin: (async function* () {})(),
    });
    return { code, out, err, last: out.trimEnd().split("\n").at(-1) ?? "" };
  } finally {
    spy.mockRestore();
  }
}
const erase = (...args: string[]) =>
  run("--transcripts", "--blocks", "--store", "none.json", ...args);

describe("omega memory erase --transcripts with a state folder", () => {
  const variable = (): void => void vi.stubEnv("OMEGA_STATE_DIR", root);
  const setting = (): void =>
    writeFileSync(path.join(home, "config.json"), JSON.stringify({ chat: { stateDir: root } }));

  it.each([
    ["OMEGA_STATE_DIR", variable],
    ["chat.stateDir", setting],
  ])("finds the chats that are saved there (%s) and those in the project", async (_name, set) => {
    set();
    await chat("s1", "s1 in state", { store: inState });
    await chat("s2", "s2 of the project");
    await chat("s3", "another project's", { store: inState, project: "other" });
    const preview = await erase("--workspace-id", "shop", "--dry-run", "--json");
    expect(JSON.parse(preview.out)).toMatchObject({
      sessionsMatched: 2,
      sessionStores: [OWN, inState],
      trajectoriesMatched: 2,
    });
    const done = await erase("--workspace-id", "shop");
    expect([done.code, turns()]).toEqual([0, ["another project's"]]);
    expect([await saved(OWN), await saved(inState)]).toEqual([[], ["s3"]]);
    expect(done.last).toContain("not erased here: nothing");
  });

  it("--user erases the user's sessions there with their past turns", async () => {
    variable();
    await chat("s1", "dana's", { store: inState, user: "dana" });
    await chat("s2", "lee's", { store: inState, user: "lee" });
    const done = await erase("--user", "dana");
    expect([done.code, turns(), await saved(inState)]).toEqual([0, ["lee's"], ["s2"]]);
    expect(done.out).toContain("chat session s1 erased");
  });

  it("says so and exits with 3 when the config that can name the folder cannot be read", async () => {
    const config = path.join(home, "config.json");
    writeFileSync(config, "{");
    await chat("s1", "older", { names: null });
    const words = `any chat sessions in a state folder (${config} cannot be read)`;
    const none = await erase("--workspace-id", "nobody");
    expect([none.code, none.err]).toEqual([1, expect.stringContaining(`Not erased: ${words}.`)]);
    const done = await erase("--workspace-id", "shop");
    expect([done.code, turns(), await saved(OWN)]).toEqual([3, ["older"], []]);
    expect(done.last).toContain(words);
    expect(done.out).toContain(
      `1 trajectory (records of past turns), which may be of a chat session that stays: ${config}, which can name a state folder, cannot be read`,
    );
    const check = await run("--verify-receipts", "--store", "none.json");
    expect([check.code, check.out]).toEqual([3, expect.stringContaining(`not checked: ${words}`)]);
    expect(check.out).toContain("1 receipt re-checked: 1 verified");
    // With the variable it is known where the chats are, whatever the file says.
    variable();
    await chat("s4", "known", { store: inState });
    // So the turns that stayed for it go too.
    const known = await erase("--workspace-id", "shop");
    expect([known.code, turns()]).toEqual([0, []]);
  });

  it("the later check of the receipts looks there too", async () => {
    variable();
    await chat("s1", "s1 in state", { store: inState });
    expect((await erase("--workspace-id", "shop", "--receipt-dir", "receipts")).code).toBe(0);
    const check = ["--verify-receipts", "--receipt-dir", "receipts", "--store", "none.json"];
    expect((await run(...check)).code).toBe(0);
    const [receipt] = readdirSync(path.join(folder, "receipts"));
    await chat("s5", "new", { store: inState });
    const records = path.join(inState.replace(/\.json$/u, ".v2"), "records");
    const [name] = readdirSync(records);
    const row = JSON.parse(readFileSync(path.join(records, String(name)), "utf8"));
    const id = path.basename(String(receipt), ".json");
    writeFileSync(path.join(records, `${id}.json`), JSON.stringify({ ...row, id }));
    const back = await run(...check);
    expect([back.code, back.out]).toEqual([
      3,
      expect.stringContaining("the chat session is in the store again"),
    ]);
  });
});

describe("one folder with the chats of every project (OMEGA_CHAT_STATE_DIR)", () => {
  const shared = (): string => path.join(root, "chat-sessions.json");
  /** Two projects, each with a session `s1`, and one of an early version that names no project. */
  const chats = async (): Promise<void> => {
    vi.stubEnv("OMEGA_CHAT_STATE_DIR", root);
    await chat("s1", "s1 here", { store: shared(), project: "project" });
    await chat("s1", "s1 of b", { store: shared(), project: "b" });
    await chat("s2", "s2 of b", { store: shared(), project: "b", user: "dana" });
  };
  const projects = async (): Promise<unknown[]> =>
    (await new ChatSessionStoreV2(shared(), { notify: () => undefined }).list())
      .map(({ metadata }) => `${metadata?.chatSessionId} ${metadata?.projectId}`)
      .sort();

  it("--sessions takes this folder's session and names the other project's", async () => {
    await chats();
    const words = `1 chat session of the same name in the store that several projects use, of another project or of one that is not known (run this in that project's folder; --session-store ${shared()} takes every one of that name)`;
    const preview = await erase("--sessions", "s1", "--dry-run", "--json");
    expect(JSON.parse(preview.out)).toMatchObject({
      sessionsMatched: 1,
      sessionsOfOtherProjects: [{ store: shared(), count: 1 }],
    });
    const done = await erase("--sessions", "s1");
    expect([done.code, await projects()]).toEqual([0, ["s1 b", "s2 b"]]);
    expect(turns()).toEqual(["s1 of b", "s2 of b"]);
    expect(done.last).toContain(words);
    expect(done.out).not.toContain("--workspace-id"); // that takes every session of a project
    // Only the other project has one now: that is no match, and nothing goes.
    const again = await erase("--sessions", "s1");
    expect([again.code, again.err]).toEqual([1, expect.stringContaining(`Not erased: ${words}.`)]);
    expect([await projects(), turns()]).toEqual([
      ["s1 b", "s2 b"],
      ["s1 of b", "s2 of b"],
    ]);
    // The user, or the project's own id, takes them.
    expect([(await erase("--user", "dana")).code, await projects()]).toEqual([0, ["s1 b"]]);
    expect([(await erase("--workspace-id", "b")).code, await projects()]).toEqual([0, []]);
  }, 30_000); // the first one loads the module that knows a folder's project

  it("a session that names no project stays, with the past turns it may have", async () => {
    await chats();
    const records = path.join(shared().replace(/\.json$/u, ".v2"), "records");
    for (const name of readdirSync(records)) {
      const file = path.join(records, name);
      const { metadata, input, ...row } = JSON.parse(readFileSync(file, "utf8"));
      if (metadata.projectId !== "b") continue;
      const { projectId: _project, ...rest } = metadata;
      const { workspaceId: _workspace, ...run } = input;
      writeFileSync(file, JSON.stringify({ ...row, metadata: rest, input: run }));
    }
    const done = await erase("--sessions", "s1");
    expect([done.code, await projects()]).toEqual([0, ["s1 undefined", "s2 undefined"]]);
    expect(turns()).toEqual(["s1 here", "s1 of b", "s2 of b"]);
    expect(done.last).toContain("1 chat session of the same name");
  }, 30_000);

  it("is counted apart when --session-store names another store, and taken whole when it is named itself", async () => {
    await chats();
    await chat("s1", "s1 in .omega", { project: "project" });
    const own = await erase("--sessions", "s1", "--session-store", OWN);
    expect(own.last).toContain(`1 chat session in another store (--session-store ${shared()})`);
    expect(own.last).toContain("1 chat session of the same name in the store that several");
    expect((await projects()).length).toBe(3);
    const named = await erase("--sessions", "s1", "--session-store", shared());
    expect([named.code, await projects()]).toEqual([0, ["s2 b"]]);
  });
});

describe("a session that is saved in another place of the same folder", () => {
  it("keeps its past turns when --session-store leaves it out, and is counted", async () => {
    vi.stubEnv("OMEGA_STATE_DIR", root);
    // One name in both places, and a turn that names the project: whose of the two it is cannot be told.
    await chat("s1", "s1 one");
    await chat("s1", "s1 two", { store: inState });
    await chat("s2", "s2 of the project");
    await chat("s3", "s3 in state", { store: inState });
    const args = ["--workspace-id", "shop"];
    for (const [store, others, left] of [
      [OWN, inState, ["s1 one", "s1 two", "s3 in state"]],
      [inState, OWN, []],
    ] as const) {
      const done = await erase(...args, "--session-store", store);
      expect([store, done.code, turns()]).toEqual([store, 0, left]);
      if (store !== OWN) continue;
      expect(done.last).toContain("2 trajectories (records of past turns)");
      expect(done.last).toContain(`2 chat sessions in another store (--session-store ${others})`);
      expect(await saved(others)).toEqual(["s1", "s3"]);
    }
  });

  it("keeps an older turn when only the other place has a session of that name in another project", async () => {
    vi.stubEnv("OMEGA_STATE_DIR", root);
    await chat("s1", "older", { names: null });
    await chat("s1", "elsewhere's", { store: inState, project: "elsewhere" });
    const done = await erase("--workspace-id", "shop", "--session-store", OWN);
    expect([done.code, turns()]).toEqual([0, ["elsewhere's", "older"]]);
    expect(done.last).not.toContain("another store");
  });

  it("keeps every past turn of the sessions and exits with 3 when a file there cannot be read", async () => {
    vi.stubEnv("OMEGA_STATE_DIR", root);
    await chat("s1", "s1 of the project");
    await chat("s2", "s2 in state", { store: inState });
    const damaged = path.join(inState.replace(/\.json$/u, ".v2"), "records", "damaged.json");
    writeFileSync(damaged, "{");
    const args = ["--workspace-id", "shop", "--session-store", OWN];
    const words = `1 trajectory (records of past turns), which may be of a chat session that stays: damaged.json in the chat store ${inState} cannot be read`;
    const preview = await erase(...args, "--dry-run");
    expect([preview.code, preview.out]).toEqual([
      0,
      expect.stringContaining(`  not in the erase: ${words}\n`),
    ]);
    const done = await erase(...args, "--json");
    expect([done.code, turns()]).toEqual([3, ["s1 of the project", "s2 in state"]]);
    expect(JSON.parse(done.out)).toMatchObject({
      chatStoreUnread: { store: inState, files: ["damaged.json"], trajectories: 1 },
      sessionsElsewhere: [{ store: inState, count: 1 }],
    });
  });

  it("names a store beside the usual one, which chats were started with, and keeps what its sessions may have", async () => {
    const beside = path.join(".omega", "second.json");
    await chat("s1", "s1 of the project");
    await chat("s2", "s2 of the project");
    await chat("s1", "s1 beside", { store: beside });
    const preview = await erase("--workspace-id", "shop", "--dry-run");
    expect(preview.out).toContain("  not in the erase: 1 chat session in another store");
    const done = await erase("--workspace-id", "shop");
    expect([done.code, turns()]).toEqual([0, ["s1 beside", "s1 of the project"]]);
    expect(done.last).toContain(`1 chat session in another store (--session-store ${beside})`);
    expect([await saved(OWN), await saved(beside)]).toEqual([[], ["s1"]]);
    const rest = await erase("--workspace-id", "shop", "--session-store", beside);
    expect([rest.code, turns(), await saved(beside)]).toEqual([0, [], []]);
  });

  it.each([true, false])(
    "a copy of one session in both places goes from both; one receipt (whole: %s)",
    async (whole) => {
      await chat("s1", "s1");
      vi.stubEnv("OMEGA_STATE_DIR", root);
      const folderOf = (store: string): string =>
        path.join(path.resolve(folder, store).replace(/\.json$/u, ".v2"), "records");
      mkdirSync(folderOf(inState), { recursive: true });
      const [name] = readdirSync(folderOf(OWN)).map(String) as [string];
      const text = readFileSync(path.join(folderOf(OWN), name));
      writeFileSync(path.join(folderOf(inState), name), text);
      // A file in the first store that still holds the session: the later, verified copy does not hide that.
      if (!whole) writeFileSync(path.join(folderOf(OWN), "..", "left.txt"), text);
      const done = await erase("--workspace-id", "shop", "--receipt-dir", "receipts");
      expect([done.code, turns()]).toEqual([whole ? 0 : 3, []]);
      expect([await saved(OWN), await saved(inState)]).toEqual([[], []]);
      const receipts = path.join(folder, "receipts");
      const written = readdirSync(receipts).map((file) =>
        JSON.parse(readFileSync(path.join(receipts, file), "utf8")),
      );
      expect(written).toEqual([expect.objectContaining({ verified: whole })]);
      const check = await run(
        ...["--verify-receipts", "--receipt-dir", "receipts", "--store", "none.json"],
      );
      expect(check.code).toBe(whole ? 0 : 3);
    },
  );
});

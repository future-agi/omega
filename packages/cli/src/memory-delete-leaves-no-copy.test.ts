// `/forget` and `omega memory delete` leave no copy of a remembered fact in any file of the home and the project, or say which one is
// left. Evidence class: deterministic fixtures through the public entries, with turns written by the chat's own bridge in temp folders.
// The memory file is encrypted, so it is searched as it reads with its key, with its log. No model, no network. Made-up words.
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore, isSealedMemoryFile, type MemoryRecord } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHAT_AGENT_ID } from "./chat/agent-runtime.js";
import { pastTurnsWithoutDeletedChats } from "./chat/deleted-chat-memory.js";
import { createMemoryTransparencySlashCommand } from "./chat/memory-transparency-surface.js";
import { createTrajectDbBridge, defaultTrajectDbStorePath } from "./chat/trajectdb-bridge.js";
import { keepSocietyRun, societyRunStorePath } from "./society/run-record.js";
import { memoryCommand } from "./memory-command.js";

const FACT = "The staging server is called heron-four";
const ASKED = "Please remember that our staging server is called heron-four.";
const OTHER = "Sort the third column of the sales table";
const PDF = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 144]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length 58>>stream
BT /F1 12 Tf 20 100 Td (The badge number is 4417.) Tj ET
endstream endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
trailer<</Root 1 0 R>>
%%EOF
`;

/** While it is set, no file of past turns can be replaced or removed, also not by root. */
const readOnly = vi.hoisted(() => ({ on: false }));
vi.mock("node:fs", async (load) => {
  const real = await load<typeof import("node:fs")>();
  const refuse = (file: string): void => {
    if (readOnly.on && file.endsWith(".jsonl"))
      throw Object.assign(new Error("read-only file system"), { code: "EROFS" });
  };
  const renameSync = (from: string, to: string): void => {
    refuse(to);
    real.renameSync(from, to);
  };
  const rm: typeof real.rmSync = (file, options) => {
    refuse(String(file));
    real.rmSync(file, options);
  };
  return { ...real, renameSync, rmSync: rm, default: { ...real, renameSync, rmSync: rm } };
});

let root = "",
  shop = "",
  file = "",
  turns = "";
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-no-copy-")));
  shop = path.join(root, "shop");
  file = path.join(shop, ".omega", "chat-memory.json");
  mkdirSync(path.dirname(file), { recursive: true });
  for (const [name, value] of Object.entries({
    ...{ HOME: path.join(root, "home"), USERPROFILE: path.join(root, "home") },
    ...{ OMEGA_HOME: path.join(root, "omega"), OMEGA_TRAJECTDB_AUTODETECT: "0" },
    ...{ OMEGA_BRAIN_DIR: path.join(root, "brain"), OMEGA_STATE_DIR: undefined },
    ...{ OMEGA_TRAJECTDB_URL: undefined, TRAJECTDB_URL: undefined },
    ...{ GEMINI_API_KEY: undefined, GOOGLE_API_KEY: undefined, OPENROUTER_API_KEY: undefined },
  }))
    vi.stubEnv(name, value);
  vi.spyOn(process, "cwd").mockReturnValue(shop);
  turns = defaultTrajectDbStorePath(process.env);
});
afterEach(() => {
  readOnly.on = false;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const memory = () => new FileMemoryStore(file);
const bridge = (user?: string, workspaceRoot = shop) =>
  createTrajectDbBridge({
    ...{ workspaceRoot, env: process.env, autoDetect: false },
    ...(user !== undefined ? { userId: user } : {}),
  });
const turn = (goal: string, sessionId: string, user?: string, folder = shop) =>
  bridge(user, folder).recordTurn({
    ...{ workspace: folder, goal, model: "fixture", sessionId },
    ...{ toolsUsed: ["remember"], status: "completed" },
  });
const remember = (content = FACT, more: { ownerId?: string; orgId?: string } = {}) =>
  memory().put({
    ...{ scope: "ownerId" in more ? "user" : "workspace", workspaceId: "shop", content, ...more },
    ...{ agentId: CHAT_AGENT_ID, tags: ["user-fact", "conversation"], importance: 0.9 },
  });

/** A PDF to ingest, in `folder`. */
function pdfIn(folder: string): string {
  const pdf = path.join(folder, "badge.pdf");
  writeFileSync(pdf, PDF);
  return pdf;
}

/** The files under the temp folder that have `words`, whatever they are. */
async function copiesOf(words: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of readdirSync(root, { recursive: true }) as string[]) {
    const one = path.join(root, name);
    if (statSync(one).isFile() && (await textOf(one)).includes(words)) found.push(name);
  }
  return found.sort();
}
async function textOf(one: string): Promise<string> {
  const raw = readFileSync(one, "latin1");
  if (!isSealedMemoryFile(raw)) return raw;
  const store = new FileMemoryStore(one, { readLog: false });
  const all = { allTenants: true } as const;
  const parts = [store.list(undefined, all), store.listTombstones(all), store.listOperations()];
  return JSON.stringify(await Promise.all(parts));
}
/** The chats whose turns are in the file of past turns. */
const chatsLeft = (from = turns): string[] =>
  !existsSync(from)
    ? []
    : readFileSync(from, "utf8")
        .split("\n")
        .flatMap(
          (line) => /"sessionId":"([^"]*)"/u.exec(/"goal":/u.test(line) ? line : "")?.[1] ?? [],
        )
        .sort();
const recalled = async (user?: string) =>
  (await bridge(user).recallForPrompt(ASKED)).hits.map(({ record }) => record.goal);

/** A chat in line mode, as chat-command.ts puts it together. */
function chat(user?: string) {
  const store = memory();
  pastTurnsWithoutDeletedChats(bridge(user), store, async () => undefined);
  let said = "";
  const command = createMemoryTransparencySlashCommand({
    io: { stdout: { write: (text: string) => ((said += text), true) } },
    ...{ json: true, memory: store, projectId: "shop", sessionId: "now", agentId: CHAT_AGENT_ID },
    ...(user !== undefined ? { userId: user } : {}),
  });
  return async (line: string) => {
    said = "";
    await command.run(line, undefined as never);
    return JSON.parse(said) as Record<string, unknown> & {
      erased?: { content: string; verified: boolean }[];
      failed?: { content: string; reason: string }[];
      left?: string[];
    };
  };
}
async function run(...args: string[]) {
  let text = "";
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const code = await memoryCommand(args, {
    stdout: { write: (chunk: string | Uint8Array) => ((text += String(chunk)), true) },
    stdin: (async function* () {})(),
  });
  return { code, text };
}
async function json(...args: string[]) {
  const { code, text } = await run(...args, "--json");
  return { code, body: JSON.parse(text) as Record<string, unknown> & { receipt: Receipt } };
}
interface Receipt extends Record<string, unknown> {
  verified: boolean;
}

const HOW = [
  ["omega memory delete", []],
  ["omega memory delete --erase", ["--erase"]],
] as const;

describe.each(HOW)("%s", (_name, flags) => {
  const del = (id: string, ...more: string[]) =>
    json("delete", id, ...flags, ...more, "--store", file);

  it("leaves no copy of the fact in any file, and its receipt is verified", async () => {
    const { id } = await remember();
    await turn(ASKED, "asked");
    await turn(OTHER, "other");
    expect((await copiesOf("heron-four")).length).toBeGreaterThan(1);
    const { code, body } = await del(id);
    expect(await copiesOf("heron-four")).toEqual([]);
    expect(code).toBe(0);
    expect(body.receipt).toMatchObject({
      ...{ deleted: true, verified: true, trajectoriesMatched: 1, trajectoriesErased: 1 },
    });
    expect(chatsLeft()).toEqual(["other"]);
  });

  it("ends with 3 and names the file when a past turn cannot be taken out, and a /forget completes it", async () => {
    const { id } = await remember();
    await turn(ASKED, "asked");
    readOnly.on = true;
    const failed = await del(id);
    expect(failed.code).toBe(3);
    expect(failed.body.receipt).toMatchObject({
      ...{ verified: false, trajectoryFilesFailed: [{ file: turns, code: "EROFS" }] },
    });
    expect(await recalled()).toEqual([]);
    readOnly.on = false;
    expect(await copiesOf("heron-four")).toEqual([path.relative(root, turns)]);
    // A /forget with its words finds it.
    await chat()("/forget heron-four --yes");
    expect(await copiesOf("heron-four")).toEqual([]);
  });

  it("ends with 3 for a damaged line that may have the fact", async () => {
    const { id } = await remember();
    await turn(OTHER, "other");
    appendFileSync(turns, `{"goal":"${ASKED}\n`);
    const { code, body } = await del(id);
    expect([code, body.receipt.verified]).toEqual([3, false]);
    expect(body.receipt["trajectoryFilesFailed"]).toEqual([
      { file: turns, code: "damaged line", lines: [2] },
    ]);
  });

  it("takes the turns of the fact's own user in this folder, and no chat is given the one of another folder", async () => {
    const { id } = await remember(FACT, { ownerId: "dana" });
    await turn(ASKED, "of-dana", "dana");
    await turn(ASKED, "elsewhere", "dana", path.join(root, "bakery"));
    await turn(ASKED, "of-lee", "lee");
    await turn(ASKED, "of-nobody");
    const { code, body } = await del(id);
    expect(chatsLeft(defaultTrajectDbStorePath(process.env, "dana"))).toEqual(["elsewhere"]);
    expect(chatsLeft(defaultTrajectDbStorePath(process.env, "lee"))).toEqual(["of-lee"]);
    expect(chatsLeft()).toEqual(["of-nobody"]);
    expect([code, body.receipt["trajectoriesElsewhere"]]).toEqual([0, 1]);
    expect(await recalled("dana")).toEqual([]);
    expect(JSON.stringify(body)).not.toContain("lee");
  });

  it("takes the original file of an ingest with the memory made from it", async () => {
    writeFileSync(path.join(shop, "badge.pdf"), PDF);
    const pdf = path.join(shop, "badge.pdf");
    await run("ingest", pdf, "--workspace", "w-1", "--store", file);
    rmSync(pdf);
    const made = await memory().list(undefined, { allTenants: true });
    expect(made).toHaveLength(1);
    expect(await copiesOf("%PDF-1.4")).toHaveLength(1);
    const { code, body } = await del(made[0]!.id);
    expect(await copiesOf("%PDF-1.4")).toEqual([]);
    expect(code).toBe(0);
    expect(body.receipt["mediaFiles"]).toMatchObject([{ files: 1, erased: true }]);
  });

  it("erases matching society-runs.sqlite records and leaves zero raw-byte copies", async () => {
    const secret = "private fact 7f2a";
    const { id } = await remember(secret);
    const runStore = societyRunStorePath(process.env)!;
    await keepSocietyRun(runStore, {
      goal: secret,
      model: "echo",
      result: `summary: ${secret}`,
      status: "succeeded",
      startedAt: Date.now(),
      report: { members: [{ answer: secret }] },
    });
    await keepSocietyRun(runStore, {
      goal: "benign goal stays",
      model: "echo",
      result: "benign result",
      status: "succeeded",
      startedAt: Date.now(),
      report: { members: [] },
    });
    expect((await copiesOf(secret)).length).toBeGreaterThan(1);
    const { code, body } = await del(id);
    expect(code).toBe(0);
    expect(body.receipt).toMatchObject({ deleted: true, verified: true, societyRunsErased: 1 });
    expect(await copiesOf(secret)).toEqual([]);
    const raw = readFileSync(runStore);
    expect(raw.includes(Buffer.from(secret, "utf8"))).toBe(false);
    expect(raw.includes(Buffer.from("benign goal stays", "utf8"))).toBe(true);
  });
});

it("a plain delete of an unknown id still exits 0, and one that leaves nothing says no more than before", async () => {
  await remember();
  expect(await run("delete", "mem_none", "--store", file)).toEqual({
    ...{ code: 0, text: "memory mem_none not found\n" },
  });
  const { id } = await remember("Standup is at ten");
  expect(await run("delete", id, "--store", file)).toEqual({
    ...{ code: 0, text: `memory ${id} deleted\n` },
  });
});

it.skipIf(process.getuid?.() === 0)(
  "takes nothing beside a memory that cannot be written",
  async () => {
    await run("ingest", pdfIn(root), "--workspace", "shop", "--store", file);
    rmSync(path.join(root, "badge.pdf"));
    const [made] = await memory().list(undefined, { allTenants: true });
    await memory().update(made!.id, { content: FACT, tags: [...made!.tags, "user-fact"] });
    await turn(ASKED, "asked");
    chmodSync(path.dirname(file), 0o555);
    try {
      for (const flags of [[], ["--erase"], ["--all-tenants", "--requested-by", "ops"]])
        await expect(run("delete", made!.id, ...flags, "--store", file)).rejects.toThrow();
      await chat()("/forget heron-four --yes").catch(() => undefined);
    } finally {
      chmodSync(path.dirname(file), 0o755);
    }
    expect(chatsLeft()).toEqual(["asked"]);
    expect(await copiesOf("%PDF-1.4")).toHaveLength(1);
    expect(await memory().list(undefined, { allTenants: true })).toHaveLength(1);
  },
);

it("a snapshot of before brings back a record also when it is deleted twice", async () => {
  const bundle = path.join(root, "before.json");
  const { id } = await remember();
  await run("snapshot", "export", "--out", bundle, "--store", file);
  await memory().delete(id); // as an earlier version did: the log keeps the text
  await run("delete", id, "--store", file);
  await run("delete", id, "--store", file);
  await run("snapshot", "restore", "--bundle", bundle, "--store", file);
  expect((await memory().list()).map((record) => record.id)).toEqual([id]);
});

it("a snapshot of before brings back what a plain delete took, and not what an erase took", async () => {
  const bundle = path.join(root, "before.json");
  const restore = () => run("snapshot", "restore", "--bundle", bundle, "--store", file);
  const { id } = await remember();
  await run("snapshot", "export", "--out", bundle, "--store", file);
  await run("delete", id, "--store", file);
  await restore();
  expect((await memory().list()).map((record) => record.id)).toEqual([id]);
  await run("delete", id, "--erase", "--store", file);
  await expect(restore()).rejects.toThrow("were erased from this store");
});

it("a delete across tenants takes the past turns, and says that the operation log keeps the text", async () => {
  const { id } = await remember(FACT, { orgId: "acme" });
  await turn(ASKED, "asked");
  const across = ["--all-tenants", "--requested-by", "ops"];
  const { code, text } = await run("delete", id, ...across, "--store", file);
  expect(code).toBe(0);
  expect(chatsLeft()).toEqual([]);
  expect(text).toBe(
    `memory ${id} deleted across tenants\nalso erased: 1 record of a past turn with it\n`,
  );
  expect(process.stderr.write).toHaveBeenCalledWith(
    `The operation log keeps its text, beside who deleted it. omega memory delete ${id} --erase takes the text out.\n`,
  );
  expect(await copiesOf("heron-four")).toEqual([path.relative(root, file)]);
  expect((await run("delete", id, "--erase", "--store", file)).code).toBe(0);
  expect(await copiesOf("heron-four")).toEqual([]);
});

describe("/forget", () => {
  const ofFact = (answer: { erased?: { content: string; verified: boolean }[] }) =>
    answer.erased?.find(({ content }) => content === FACT);

  it("leaves no copy of the fact in any file, and says verified", async () => {
    await remember();
    await turn(ASKED, "asked");
    await turn(OTHER, "other");
    const answer = await chat()("/forget heron-four --yes");
    expect(await copiesOf("heron-four")).toEqual([]);
    expect(answer["ok"]).toBe(true);
    expect(answer.erased).toHaveLength(2);
    expect(answer.erased!.every(({ verified }) => verified)).toBe(true);
    expect(chatsLeft()).toEqual(["other"]);
  });

  it("an undo puts the fact and its request back, also after a second one, and nothing of it is written before", async () => {
    await remember();
    await turn(ASKED, "asked");
    const say = chat();
    await say("/forget heron-four --yes");
    expect(await copiesOf("heron-four")).toEqual([]);
    expect((await say("/forget undo"))["ok"]).toBe(true);
    expect((await memory().list()).map(({ content }: MemoryRecord) => content)).toEqual([FACT]);
    expect(chatsLeft()).toEqual(["asked"]);
    expect(await recalled()).toEqual([ASKED]);
    await say("/forget heron-four --yes");
    expect(await copiesOf("heron-four")).toEqual([]);
    await say("/forget undo");
    expect(chatsLeft()).toEqual(["asked"]);
  });

  it("confirms nothing when a past turn cannot be taken out: it is named, and no chat is given it", async () => {
    await remember();
    await turn(ASKED, "asked");
    readOnly.on = true;
    const answer = await chat()("/forget heron-four --yes");
    expect(ofFact(answer)?.verified).toBe(false);
    expect(answer["ok"]).toBe(false);
    expect(answer.failed).toMatchObject([{ reason: "EROFS" }]);
    expect(answer.left?.join("\n")).toContain("trajectories.jsonl");
    expect(await recalled()).toEqual([]);
    readOnly.on = false;
    // Typed again, it goes on.
    const again = await chat()("/forget heron-four --yes");
    expect(again.erased?.every(({ verified }) => verified)).toBe(true);
    expect(await copiesOf("heron-four")).toEqual([]);
  });

  it("confirms nothing for a damaged line that may have the fact", async () => {
    await remember();
    await turn(OTHER, "other");
    appendFileSync(turns, `{"goal":"${ASKED}\n`);
    const answer = await chat()("/forget heron-four --yes");
    expect(ofFact(answer)?.verified).toBe(false);
    expect(answer.left?.join("\n")).toContain("damaged: line 2");
  });

  it("of a user takes that user's turns in this folder only", async () => {
    await remember(FACT, { ownerId: "dana" });
    await turn(ASKED, "of-dana", "dana");
    await turn(ASKED, "elsewhere", "dana", path.join(root, "bakery"));
    await turn(ASKED, "of-lee", "lee");
    const answer = await chat("dana")("/forget heron-four --yes");
    expect(chatsLeft(defaultTrajectDbStorePath(process.env, "dana"))).toEqual(["elsewhere"]);
    expect(chatsLeft(defaultTrajectDbStorePath(process.env, "lee"))).toEqual(["of-lee"]);
    expect(answer.left?.join("\n")).toContain("of another folder");
    expect(await recalled("dana")).toEqual([]);
  });

  it("takes the original file of a memory with it, and an undo says that it stays gone", async () => {
    const pdf = path.join(root, "badge.pdf");
    writeFileSync(pdf, PDF);
    await run("ingest", pdf, "--workspace", "shop", "--store", file);
    rmSync(pdf);
    const [made] = await memory().list(undefined, { allTenants: true });
    await memory().update(made!.id, { tags: [...made!.tags, "user-fact"] });
    const say = chat();
    const answer = await say("/forget badge 4417 --yes");
    expect(await copiesOf("%PDF-1.4")).toEqual([]);
    expect(answer.left?.join("\n")).toContain("An undo does not bring it back.");
    await say("/forget undo");
    // Nobody can say of the file of the memory that is back whether it is gone.
    const again = await say("/forget badge 4417 --yes");
    expect(again.erased?.[0]?.verified).toBe(false);
  });

  it("takes nothing at all when the memory file may not be written", async () => {
    writeFileSync(file, readFileSync(await clearCopy()));
    await turn(ASKED, "asked");
    const [{ id }] = (await new FileMemoryStore(file, { encryption: false }).list()) as [
      MemoryRecord,
    ];
    await expect(run("delete", id, "--store", file)).rejects.toThrow("read-only");
    expect(chatsLeft()).toEqual(["asked"]);
  });
});

/** A memory file in clear text, as an earlier release left it. */
async function clearCopy(): Promise<string> {
  const clear = path.join(root, "clear.json");
  await new FileMemoryStore(clear, { encryption: false, readLog: false }).put({
    ...{ scope: "workspace", workspaceId: "shop", agentId: CHAT_AGENT_ID, content: FACT },
    ...{ tags: ["user-fact"], importance: 0.9 },
  });
  return clear;
}

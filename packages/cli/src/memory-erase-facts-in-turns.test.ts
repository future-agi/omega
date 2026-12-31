// `omega memory erase` of a remembered fact also takes the records of the project's past turns that have it in their words. Evidence
// class: deterministic fixtures through the public CLI entry (memoryCommand), with turns written by the chat's own bridge in temp
// folders. No model, no network. Made-up words.
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type AgentSpec, FileMemoryStore } from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { persistTranscript, resolveSessionRecord } from "./chat/session-controls.js";
import { ChatSessionStoreV2 } from "./chat/session-store-v2.js";
import { createTrajectDbBridge, defaultTrajectDbStorePath } from "./chat/trajectdb-bridge.js";
import { memoryCommand } from "./memory-command.js";

const FACT = "The staging server is called heron-four";
const ASKED = "Please remember that our staging server is called heron-four.";
const OTHER = "Sort the third column of the sales table";
const AGENT: AgentSpec = {
  ...{ id: "omega-chat", name: "Omega Chat" },
  ...{ instructions: "Chat.", model: "fixture" },
};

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
  shared = "";
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-erase-facts-")));
  shop = path.join(root, "shop");
  mkdirSync(path.join(shop, ".omega"), { recursive: true });
  for (const [name, value] of Object.entries({
    ...{ HOME: path.join(root, "home"), USERPROFILE: path.join(root, "home") },
    ...{ OMEGA_HOME: path.join(root, "omega"), OMEGA_TRAJECTDB_AUTODETECT: "0" },
    ...{ OMEGA_TRAJECTDB_URL: undefined, TRAJECTDB_URL: undefined },
  }))
    vi.stubEnv(name, value);
  vi.spyOn(process, "cwd").mockReturnValue(shop);
  shared = defaultTrajectDbStorePath(process.env);
});
afterEach(() => {
  readOnly.on = false;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const bridge = (user?: string, workspaceRoot = shop) =>
  createTrajectDbBridge({
    ...{ workspaceRoot, env: process.env, autoDetect: false },
    ...(user !== undefined ? { userId: user } : {}),
  });
const turn = (goal: string, sessionId: string, user?: string, folder = shop) =>
  bridge(user, folder).recordTurn({
    ...{ workspace: folder, goal, model: "fixture", sessionId },
    ...{ toolsUsed: ["shell"], status: "completed" },
  });
const remember = (content: string, more: { ownerId?: string; orgId?: string } = {}) =>
  new FileMemoryStore(path.join(shop, ".omega", "chat-memory.json")).put({
    ...{ scope: "workspace", workspaceId: "shop", content, ...more },
    ...{ tags: ["user-fact"], importance: 0.8 },
  });
/** The requests that are still in a file, each with the name of its chat. */
function left(): string[] {
  const folder = path.dirname(shared);
  return (readdirSync(folder, { recursive: true }) as string[])
    .filter((name) => name.endsWith(".jsonl"))
    .flatMap((name) => readFileSync(path.join(folder, name), "utf8").split("\n"))
    .flatMap((line) => /"sessionId":"([^"]*)"/u.exec(/"goal":/u.test(line) ? line : "")?.[1] ?? [])
    .sort();
}
async function erase(...args: string[]) {
  let text = "";
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const at = (name: string): string => path.join(shop, ".omega", name);
  const files = ["--store", at("chat-memory.json"), "--receipt-dir", at("receipts")];
  if (args.includes("--transcripts")) files.push("--session-store", at("chat-sessions.json"));
  const code = await memoryCommand(["erase", ...args, ...files], {
    stdout: { write: (chunk: string | Uint8Array) => ((text += String(chunk)), true) },
    stdin: (async function* () {})(),
  });
  return { code, text };
}
async function json(...args: string[]) {
  const { code, text } = await erase(...args, "--json");
  return { code, body: JSON.parse(text) as Record<string, unknown> };
}

it("the turns with an erased fact go, in its words or in others, and every other turn stays", async () => {
  await remember(FACT);
  await turn(ASKED, "asked");
  await turn(`Deploy it. ${FACT}!`, "said");
  await turn(OTHER, "other");
  await turn(ASKED, "of-dana", "dana");
  await turn(ASKED, "of-bakery", undefined, path.join(root, "bakery"));
  const preview = await erase("--workspace-id", "shop", "--dry-run");
  expect(preview.code).toBe(0);
  expect(preview.text).toContain("  2 records of past turns\n");
  expect(left()).toHaveLength(5);
  const { code, body } = await json("--workspace-id", "shop");
  expect(code).toBe(0);
  expect(body).toMatchObject({
    ...{ erased: 1, verified: 1 },
    ...{ trajectoriesMatched: 2, trajectoriesErased: 2, trajectoriesElsewhere: 1 },
  });
  expect(left()).toEqual(["of-bakery", "of-dana", "other"]);
  expect((await bridge().recallForPrompt(ASKED)).hits.map(({ record }) => record.goal)).toEqual(
    expect.not.arrayContaining([expect.stringContaining("Deploy it")]),
  );
});

it("says how many went, and that the same words stay in another folder", async () => {
  await remember(FACT);
  await turn(ASKED, "asked");
  await turn(ASKED, "of-bakery", undefined, path.join(root, "bakery"));
  const { text } = await erase("--workspace-id", "shop");
  expect(text).toContain("  1 record of a past turn erased\n");
  expect(text).toContain("1 record of a past turn with the words of an erased fact stays");
});

it("a fact of a user takes that user's turns only", async () => {
  await remember(FACT, { ownerId: "dana" });
  await turn(ASKED, "of-dana", "dana");
  await turn(OTHER, "of-dana-too", "dana");
  await turn(ASKED, "of-lee", "lee");
  await turn(ASKED, "of-nobody");
  const { code, body } = await json("--workspace-id", "shop");
  expect([code, body["trajectoriesErased"]]).toEqual([0, 1]);
  expect(JSON.stringify(body)).not.toContain("lee");
  expect(left()).toEqual(["of-dana-too", "of-lee", "of-nobody"]);
});

it("a turn that goes with its chat is counted once", async () => {
  const store = new ChatSessionStoreV2(path.join(shop, ".omega", "chat-sessions.json"), {
    notify: () => undefined,
  });
  const record = await resolveSessionRecord(store, AGENT, "asked", "shop", undefined);
  await persistTranscript(store, record.id, [{ role: "user", content: ASKED }]);
  await remember(FACT);
  await turn(ASKED, "asked");
  await turn(ASKED, "again");
  await turn(OTHER, "other");
  const args = ["--workspace-id", "shop", "--transcripts"];
  expect((await json(...args, "--dry-run")).body).toMatchObject({ trajectoriesMatched: 2 });
  expect((await json(...args)).body).toMatchObject({
    ...{ trajectoriesMatched: 2, trajectoriesErased: 2 },
  });
  expect(left()).toEqual(["other"]);
});

it("no turn goes with --org-id, as a turn names no org, or with a record that is no remembered fact", async () => {
  await remember(FACT, { orgId: "acme" });
  await turn(ASKED, "asked");
  await erase("--workspace-id", "shop", "--org-id", "acme");
  expect(left()).toEqual(["asked"]);
  await new FileMemoryStore(path.join(shop, ".omega", "chat-memory.json")).put({
    ...{ scope: "workspace", workspaceId: "shop", content: ASKED, tags: [], importance: 0.5 },
  });
  await erase("--workspace-id", "shop");
  expect(left()).toEqual(["asked"]);
});

it("ends with 3 when the file cannot be changed: it is named, and no chat recalls the turn", async () => {
  await remember(FACT);
  await turn(ASKED, "asked");
  expect((await bridge().recallForPrompt(ASKED)).hits).toHaveLength(1);
  readOnly.on = true;
  const { code, body } = await json("--workspace-id", "shop");
  expect(code).toBe(3);
  expect(body).toMatchObject({
    ...{ trajectoriesMatched: 1, trajectoriesErased: 0 },
    trajectoryFilesFailed: [{ file: shared, code: "EROFS" }],
  });
  expect((await bridge().recallForPrompt(ASKED)).hits).toEqual([]);
});

it("ends with 3 for a damaged line that may have the fact, and not for another one", async () => {
  await turn(OTHER, "other");
  appendFileSync(shared, `{"goal":"${OTHER}\n`);
  await remember(FACT);
  expect((await erase("--workspace-id", "shop")).code).toBe(0);
  appendFileSync(shared, `{"goal":"${ASKED}\n`);
  await remember(FACT);
  const { code, text } = await erase("--workspace-id", "shop");
  expect(code).toBe(3);
  expect(text).toContain("may still have the words of an erased fact (damaged: line 3)");
  expect(text).not.toContain("heron-four");
});

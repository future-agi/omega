/** `omega memory erase --verify-receipts` on the receipts of erased chat sessions. The stores are the chat's own and the memory's, in a temp folder. */
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type AgentSpec, FileMemoryStore, type Message } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { persistTranscript, resolveSessionRecord } from "./chat/session-controls.js";
import { ChatSessionStoreV2, chatSessionStoreV2Root } from "./chat/session-store-v2.js";
import {
  TOOL_OUTPUT_DIRECTORY,
  toolOutputSessionDirectory,
} from "./chat/tui/tool-output-artifacts.js";
import { memoryCommand } from "./memory-command.js";

const AGENT: AgentSpec = { id: "chat", name: "Chat", instructions: "Chat.", model: "fixture" };
const WORDS = "SYNTH the locker code is synthetic";
let dir: string;
let memory: string;
let sessions: string;
let receipts: string;

async function run(args: readonly string[]): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((text) => {
    err += String(text);
    return true;
  });
  const stdin = (async function* () {})();
  const stdout = {
    write: (text: string) => {
      out += text;
    },
  };
  try {
    return { code: await memoryCommand([...args], { stdout, stdin }), out, err };
  } finally {
    spy.mockRestore();
  }
}
const verify = (...more: string[]): ReturnType<typeof run> =>
  run([
    "erase",
    "--verify-receipts",
    "--store",
    memory,
    "--receipt-dir",
    receipts,
    "--session-store",
    sessions,
    ...more,
  ]);
const erase = (): ReturnType<typeof run> =>
  run([
    "erase",
    "--user",
    "dana",
    "--transcripts",
    "--store",
    memory,
    "--receipt-dir",
    receipts,
    "--session-store",
    sessions,
  ]);

async function chat(sessionId: string, userId: string, words: string): Promise<string> {
  const store = new ChatSessionStoreV2(sessions, { notify: () => undefined });
  const history: Message[] = [
    { role: "user", content: words },
    { role: "assistant", content: "Noted." },
  ];
  const record = await resolveSessionRecord(store, AGENT, sessionId, "project", userId);
  await persistTranscript(store, record.id, history);
  return record.id;
}
/** Every file below the test's folder with its bytes. */
async function state(): Promise<string[][]> {
  const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((entry) =>
    entry.isFile(),
  );
  const names = files.map((entry) => path.join(entry.parentPath, entry.name)).sort();
  return Promise.all(names.map(async (name) => [name, await readFile(name, "base64")]));
}
const receiptOf = (id: string): string => path.join(receipts, `${id}.json`);
async function change(id: string, fields: Record<string, unknown>): Promise<void> {
  const receipt = JSON.parse(await readFile(receiptOf(id), "utf8")) as Record<string, unknown>;
  await writeFile(receiptOf(id), JSON.stringify({ ...receipt, ...fields }, null, 2));
}

let dana: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-chat-receipt-"));
  memory = path.join(dir, "memory.json");
  sessions = path.join(dir, ".omega", "chat-sessions.json");
  receipts = path.join(dir, "receipts");
  await new FileMemoryStore(memory).put({
    scope: "user",
    ownerId: "dana",
    content: "SYNTH dana walks to work",
    tags: [],
    importance: 0.5,
    metadata: {},
  } as Parameters<FileMemoryStore["put"]>[0]);
  dana = await chat("dana-1", "dana", WORDS);
  await chat("lee-1", "lee", "SYNTH lee keeps this one");
  expect((await erase()).code).toBe(0);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("the receipts of a chat session's erase", () => {
  it("verify after a correct erase, say what was not looked for, and nothing is written", async () => {
    const before = await state();
    const result = await verify();
    expect(result.code, result.out + result.err).toBe(0);
    expect(result.out.trimEnd().split("\n")).toEqual([
      `2 receipts re-checked: 2 verified (${receipts}/ against memory.json and chat-sessions.json)`,
      "1 chat session is gone from the store. A copy of the words under another session is not looked for: the receipt holds no digest of them",
    ]);
    const { receipts: rows } = JSON.parse((await verify("--json")).out) as {
      receipts: { kind?: string }[];
    };
    expect(rows.find((row) => row.kind === "chat-session")).toMatchObject({
      id: dana,
      sessionId: "dana-1",
      verified: true,
    });
    expect(await state()).toEqual(before);
  });

  it("verify without a memory store when the folder holds only them", async () => {
    for (const name of await readdir(receipts))
      if (name !== `${dana}.json`) await rm(path.join(receipts, name));
    await rm(memory);
    expect(await verify()).toMatchObject({ code: 0 });
    expect(await readdir(dir)).not.toContain("memory.json");
  });

  it("fail when the session is in the store again: its record, its row of the index, or the older single file", async () => {
    const root = chatSessionStoreV2Root(sessions);
    const record = JSON.stringify({ note: dana });
    const index = await readFile(path.join(root, "index.json"), "utf8");
    const row = JSON.stringify({ ...JSON.parse(index), entries: [{ id: dana, file: "x.json" }] });
    for (const [file, text] of [
      [path.join(root, "records", "copy.json"), record],
      [path.join(root, "left.tmp"), `{"id":"${dana}"`],
      [path.join(root, "index.json"), row],
      [sessions, `[${record}]`],
    ] as const) {
      const old = await readFile(file, "utf8").catch(() => undefined);
      await writeFile(file, text);
      const result = await verify();
      expect(result.code, file).toBe(3);
      expect(result.out).toContain(
        "chat session dana-1: the chat session is in the store again · VERIFY FAILED",
      );
      await (old === undefined ? rm(file) : writeFile(file, old));
    }
    expect((await verify()).code).toBe(0);
  });

  it("fail when tool output of the session is in the store again, also behind the person's own link", async () => {
    const root = chatSessionStoreV2Root(sessions);
    const outputs = toolOutputSessionDirectory(path.join(root, TOOL_OUTPUT_DIRECTORY), "dana-1");
    await mkdir(outputs, { recursive: true });
    const left = await verify();
    expect(left.code).toBe(3);
    expect(left.out).toContain("chat session dana-1: tool output it saved is in the store");
    await rm(outputs, { recursive: true });
    await rename(root, `${root}.real`);
    await symlink(`${root}.real`, root, process.platform === "win32" ? "junction" : "dir");
    // The person's own link is followed: what lies behind it is looked at.
    expect((await verify()).code).toBe(0);
    await writeFile(path.join(`${root}.real`, "left.tmp"), `{"id":"${dana}"`);
    expect((await verify()).code).toBe(3);
    await rm(path.join(`${root}.real`, "left.tmp"));
  });

  it("do not fail when a new session of the same name was started since", async () => {
    await chat("dana-1", "dana", "SYNTH something new");
    expect((await verify()).code).toBe(0);
  });

  it.each([
    ["a field of another kind", { turnsRemoved: "1" }],
    ["a field that is missing", { erasedAt: undefined }],
    ["a field that no erase writes", { note: "x" }],
    ["another protocol", { protocol: "omega-chat-session-erasure/v9" }],
  ])("fail as not readable with %s", async (_what, fields) => {
    await change(dana, fields);
    const result = await verify();
    expect(result.code).toBe(3);
    expect(result.out).toContain(`receipt ${dana}.json: not a readable erase receipt`);
  });

  it.each([
    ["verified, though it still loaded", { loads: true }],
    ["verified, though it was not erased", { erased: false }],
    ["verified, though another session holds the words", { heldBy: ["session dana-2"] }],
    ["another record's id", { recordId: "durable_run_other" }],
  ])("fail when the fields contradict each other: %s", async (_what, fields) => {
    await change(dana, fields);
    const result = await verify();
    expect(result.code).toBe(3);
    expect(result.out).toContain(`its receipt ${dana}.json does not read as the erase wrote it`);
  });

  it("fail when cut off, when renamed, and when the erase itself did not verify", async () => {
    const whole = await readFile(receiptOf(dana), "utf8");
    await writeFile(receiptOf(dana), whole.slice(0, 80));
    expect((await verify()).code).toBe(3);
    await writeFile(receiptOf(dana), whole);
    await rename(receiptOf(dana), receiptOf("other"));
    expect((await verify()).code).toBe(3);
    await rename(receiptOf("other"), receiptOf(dana));
    await change(dana, { verified: false, heldBy: ["session dana-2"] });
    const result = await verify();
    expect(result.code).toBe(3);
    expect(result.out).toContain(
      "chat session dana-1: its erase receipt reads verified=false · VERIFY FAILED",
    );
  });

  it("fail, and name the store, when it is not there", async () => {
    sessions = path.join(dir, "elsewhere.json");
    const result = await verify();
    expect(result.code).toBe(3);
    expect(result.out).toContain(
      `the chat session store ${sessions} is not there or cannot be read as a whole`,
    );
    expect(result.out).toContain("Next: pass --session-store");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "fail when a part of the store cannot be read",
    async () => {
      const records = path.join(chatSessionStoreV2Root(sessions), "records");
      const [file] = await readdir(records);
      for (const closed of [path.join(records, String(file)), records]) {
        const mode = closed === records ? 0o700 : 0o600;
        await chmod(closed, 0);
        const result = await verify();
        await chmod(closed, mode);
        expect(result.code).toBe(3);
        expect(result.out).toContain("cannot be read as a whole");
      }
    },
  );
});

/** A chat removes none of the turns an earlier release wrote, whatever state their memory file is in, and an erase still reaches them all. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore, isSealedMemoryFile } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryFileHeldError, MemoryFileReadOnlyError } from "../memory-file-problem.js";
import { memoryCommand } from "../memory-command.js";
import { upgradeChatMemoryFile } from "../user-data-migration.js";
import { createChatMemoryStore } from "./chat-memory-policy.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";

const FACT = "The deploy region is eu-west-3.";
const TURNS = 8;
let top: string;
let folder: string;
let file: string;
let env: NodeJS.ProcessEnv;

/** One question as the runtime writes it. Eight of them hold 800,000 characters, more than a development version of the chat kept. */
const turn = (n: number): Parameters<FileMemoryStore["put"]>[0] => ({
  scope: "session",
  sessionId: "earlier",
  workspaceId: "w",
  agentId: "omega-chat",
  content: `question ${n} ${"word ".repeat(20_000)}`,
  tags: ["conversation"],
  importance: 0.3,
  metadata: { runId: `run_${n}`, turnRole: "user" },
});
const trust = (): void => {
  recordDirectoryTrustDecision({
    workspaceRoot: folder,
    decision: "trusted",
    sessionId: "test",
    env,
  });
};
const heads = async (store: FileMemoryStore): Promise<string[]> =>
  (await store.list()).map(
    (record) => /^question \d+/u.exec(record.content)?.[0] ?? record.content,
  );

beforeEach(async () => {
  top = mkdtempSync(path.join(tmpdir(), "omega-held-memory-limit-"));
  folder = path.join(top, "project");
  file = path.join(folder, ".omega", "chat-memory.json");
  mkdirSync(path.join(top, "home"), { mode: 0o700 });
  mkdirSync(path.dirname(file), { recursive: true });
  env = { ...process.env, OMEGA_HOME: path.join(top, "home") };
  delete env.OMEGA_PROFILE;
  delete env.OMEGA_MEMORY_FILE_ENCRYPTION;
  const earlier = new FileMemoryStore(file, { encryption: false, readLog: false });
  await earlier.put({
    scope: "workspace",
    workspaceId: "w",
    content: FACT,
    tags: ["user-fact"],
    importance: 0.9,
  });
  for (let n = 1; n <= TURNS; n += 1) await earlier.put(turn(n));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(top, { recursive: true, force: true });
});

describe("a chat and the turns of an earlier release", () => {
  it("writes nothing before the folder is trusted, and removes nothing with the first turn after that", async () => {
    const plain = readFileSync(file, "utf8");
    const chat = createChatMemoryStore(file, env);
    await expect(chat.put(turn(9))).rejects.toThrow(MemoryFileHeldError);
    await expect(chat.list()).rejects.toThrow(MemoryFileHeldError);
    expect(readFileSync(file, "utf8")).toBe(plain);

    trust();
    await upgradeChatMemoryFile(file, env, () => undefined);
    expect(isSealedMemoryFile(readFileSync(file, "utf8"))).toBe(true);
    expect(await heads(chat)).toHaveLength(TURNS + 1);

    await chat.put(turn(9));
    const kept = await heads(new FileMemoryStore(file));
    expect(kept).toEqual([FACT, ...Array.from({ length: 9 }, (_, n) => `question ${n + 1}`)]);
  }, 60_000);

  it("lets `omega memory erase` reach every turn, the oldest too, and name the copy of the upgrade", async () => {
    trust();
    await upgradeChatMemoryFile(file, env, () => undefined);
    await createChatMemoryStore(file, env).put(turn(9));
    vi.stubEnv("OMEGA_HOME", env.OMEGA_HOME);
    const out: string[] = [];
    const err: string[] = [];
    const code = await memoryCommand(
      [
        ...["erase", "--workspace-id", "w", "--store", file, "--json"],
        ...["--receipt-dir", path.join(top, "receipts")],
      ],
      {
        stdout: { write: (chunk: string) => out.push(chunk) },
        stderr: { write: (chunk: string) => err.push(chunk) },
        stdin: (async function* () {})(),
      },
    );
    expect(code).toBe(3); // the copy that the upgrade made still holds the turns from before it
    const [folderOfCopy] = readdirSync(path.join(top, "home", "backups"));
    expect(err.join("")).toContain(path.join(top, "home", "backups", folderOfCopy!));
    expect(readdirSync(path.join(top, "receipts"))).toHaveLength(TURNS + 2);
    expect(await heads(new FileMemoryStore(file))).toEqual([]);
  }, 60_000);

  it("removes nothing from a file that is only read, because git tracks it", async () => {
    execFileSync("git", ["init", "-q"], { cwd: folder });
    execFileSync("git", ["add", "-f", ".omega/chat-memory.json"], { cwd: folder });
    trust();
    const plain = readFileSync(file, "utf8");
    const chat = createChatMemoryStore(file, env);
    await expect(chat.put(turn(9))).rejects.toThrow(MemoryFileReadOnlyError);
    expect(await heads(chat)).toHaveLength(TURNS + 1);
    expect(readFileSync(file, "utf8")).toBe(plain);
  }, 60_000);

  it("removes nothing from a named file that came with a folder nobody has trusted", async () => {
    rmSync(file);
    const elsewhere = new FileMemoryStore(file);
    for (let n = 1; n <= TURNS; n += 1) await elsewhere.put(turn(n));
    const chat = createChatMemoryStore(file, env, false, true);
    await chat.put(turn(9));
    expect(await heads(chat)).toHaveLength(TURNS + 1);
    trust();
    await createChatMemoryStore(file, env, false, true).put(turn(10));
    expect(await heads(new FileMemoryStore(file))).toHaveLength(TURNS + 2);
  }, 60_000);
});

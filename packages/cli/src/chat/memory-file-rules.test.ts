import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileMemoryStore,
  InMemoryDurableRunStore,
  type AgentSpec,
  type MemoryStore,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemoryFileHeldError,
  MemoryFileReadOnlyError,
  memoryFileRefusal,
} from "../memory-file-problem.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { createRoutedChatMemoryStore } from "./routed-memory-store.js";
import { createSessionLifecycleSlashCommands } from "./session-lifecycle-surface.js";

const FACT = "The deploy region is eu-west-3.";
const AGENT: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "test",
  model: "fixture",
  sandbox: { mode: "none" },
};
let top: string;
let folder: string;
let main: string;
let facts: string;
let notices: string[];

const record = (content: string, scope: "workspace" | "session" = "workspace") => ({
  scope,
  workspaceId: "app",
  ...(scope === "session" ? { sessionId: "chat-now" } : {}),
  content,
  tags: [],
  importance: 0.5,
});
/** A clear-text memory file with one fact, as a repository can bring it. */
async function track(file: string): Promise<void> {
  await new FileMemoryStore(file, { encryption: false, readLog: false }).put(record(FACT));
  for (const args of [
    ["init", "-q"],
    ["add", "-f", path.relative(folder, file)],
  ])
    execFileSync("git", args, { cwd: folder, stdio: "ignore" });
}
const trust = (): void => {
  recordDirectoryTrustDecision({ workspaceRoot: folder, decision: "trusted", sessionId: "test" });
};
const open = (): MemoryStore =>
  createRoutedChatMemoryStore({
    defaultPath: main,
    workspaceRoot: folder,
    env: process.env,
    config: { backends: [{ type: "file", path: ".omega/facts.json", scopes: ["workspace"] }] },
    notice: (line) => notices.push(line),
  });
const find = (memory: MemoryStore) =>
  memory.search({ text: "deploy region", scopes: ["workspace"], workspaceId: "app" });

beforeEach(() => {
  top = mkdtempSync(path.join(tmpdir(), "omega-routed-memory-rules-"));
  folder = path.join(top, "project");
  main = path.join(folder, ".omega", "chat-memory.json");
  facts = path.join(folder, ".omega", "facts.json");
  mkdirSync(path.join(top, "home"), { mode: 0o700 });
  mkdirSync(path.dirname(main), { recursive: true });
  vi.stubEnv("OMEGA_HOME", path.join(top, "home"));
  vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_MEMORY_FILE_ENCRYPTION", undefined);
  notices = [];
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(top, { recursive: true, force: true });
});

describe("a routed memory file that came with the folder", () => {
  it("is not read before the folder is trusted, and the notice gives the reason", async () => {
    await track(facts);
    const before = readFileSync(facts);
    const memory = open();
    expect(await find(memory)).toEqual([]);
    expect(memoryFileRefusal(memory, "read")).toBeInstanceOf(MemoryFileHeldError);
    expect(notices.join("")).toContain("held until the folder is trusted");
    expect(readFileSync(facts)).toEqual(before);
  });

  it("is read and never written in a trusted folder; a new fact goes to the chat's own file", async () => {
    await track(facts);
    trust();
    const before = readFileSync(facts);
    const memory = open();
    const [found] = await find(memory);
    expect(found?.record.content).toBe(FACT);
    const added = await memory.put(record("The staging region is us-east-1."));
    expect((await new FileMemoryStore(main).list()).map(({ id }) => id)).toEqual([added.id]);
    await expect(memory.delete(found!.record.id)).rejects.toBeInstanceOf(MemoryFileReadOnlyError);
    expect(await memory.delete(added.id)).toBe(true);
    expect(readFileSync(facts)).toEqual(before);
  });
});

describe("the chat's own memory file beside a routed one", () => {
  it("held: a search and a list fail with the reason, not with an empty answer", async () => {
    await track(main);
    const memory = open();
    await expect(find(memory)).rejects.toBeInstanceOf(MemoryFileHeldError);
    await expect(memory.list()).rejects.toBeInstanceOf(MemoryFileHeldError);
  });
});

describe("/delete --all with a memory file Omega does not change", () => {
  it.each([
    ["trusted", "memory-read-only", "read-only here"],
    ["not trusted", "memory-held", "held until the folder is trusted"],
  ])("folder %s: gives the reason and deletes nothing", async (folderIs, reason, text) => {
    await track(main);
    if (folderIs === "trusted") trust();
    const before = readFileSync(main);
    const sessions = new InMemoryDurableRunStore();
    const saved = await sessions.create({
      agent: AGENT,
      input: { input: "", sessionId: "chat-now", workspaceId: "app" },
      metadata: {
        chatSessionId: "chat-now",
        projectId: "app",
        transcript: [{ role: "user", content: "a prompt" }],
      },
    });
    const afterDelete = vi.fn(async () => undefined);
    const run = async (line: string): Promise<string> => {
      let written = "";
      await createSessionLifecycleSlashCommands({
        io: { stdout: { write: (chunk: string) => ((written += chunk), true) } },
        json: false,
        sessionStore: sessions,
        agent: AGENT,
        sessionId: "chat-now",
        projectId: "app",
        workspaceRoot: folder,
        args: ["--memory-store", main],
        sessionRecordId: saved.id,
        history: [],
        memory: open(),
        afterArchive: async () => undefined,
        afterDelete,
        afterResume: async () => undefined,
      })
        .find(({ name }) => name === "/delete")!
        .run(line, {});
      return written;
    };
    const said = await run("/delete --all confirm");
    expect(said).toContain(text);
    expect(said).toContain("Nothing was deleted: no session and no memory.");
    expect(JSON.parse(await run("/delete --all confirm --json"))).toMatchObject({
      delete: { ok: false, reason },
    });
    expect(afterDelete).not.toHaveBeenCalled();
    expect((await sessions.list())[0]?.metadata?.transcript).toHaveLength(1);
    expect(readFileSync(main)).toEqual(before);
  });
});

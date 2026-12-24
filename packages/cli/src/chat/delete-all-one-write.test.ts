import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileMemoryStore,
  InMemoryDurableRunStore,
  type AgentSpec,
  type MemoryStore,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatMemoryStore } from "./chat-memory-policy.js";
import { createRoutedChatMemoryStore } from "./routed-memory-store.js";
import { createSessionLifecycleSlashCommands, textsHeldIn } from "./session-lifecycle-surface.js";

const AGENT: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "test",
  model: "fixture",
  sandbox: { mode: "none" },
};
const TEXT = "quokka-text";

let root: string;
let file: string;
let sessions: InMemoryDurableRunStore;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-delete-all-"));
  file = path.join(root, "memory.json");
  vi.stubEnv("OMEGA_HOME", path.join(root, "home"));
  sessions = new InMemoryDurableRunStore();
  for (const id of ["chat-now", "chat-before"]) {
    await sessions.create({
      agent: AGENT,
      input: { input: "", sessionId: id, workspaceId: "app" },
      metadata: {
        chatSessionId: id,
        projectId: "app",
        transcript: [{ role: "user", content: "a prompt" }],
      },
    });
  }
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const turn = (memory: MemoryStore, index: number, fields = {}) =>
  memory.put({
    scope: "session",
    workspaceId: "app",
    sessionId: index % 2 === 0 ? "chat-now" : "chat-before",
    content: `turn ${index} ${TEXT}`,
    tags: ["conversation"],
    importance: 0.3,
    ...fields,
  });
const routed = (...backends: { scopes: ("workspace" | "user" | "org")[] }[]) =>
  createRoutedChatMemoryStore({
    defaultPath: file,
    workspaceRoot: root,
    env: {},
    config: {
      backends: backends.map((route) => ({ type: "file", path: "mine.json", ...route })),
    },
  });
const fact = (memory: MemoryStore, scope: "workspace" | "org", content: string) =>
  memory.put({
    scope,
    workspaceId: "app",
    ...(scope === "org" ? { orgId: "acme" } : {}),
    content,
    tags: [],
    importance: 0.5,
  });
/** What a new process reads from a memory file: its texts, and whether its log holds the deleted text. */
async function onDisk(name = file): Promise<{ contents: string[]; textInLog: boolean }> {
  const store = new FileMemoryStore(name);
  return {
    contents: (await store.list()).map(({ content }) => content).sort(),
    textInLog: JSON.stringify(await store.listOperations()).includes(TEXT),
  };
}
const savedSessions = async () =>
  (await sessions.list()).filter(
    ({ metadata }) => ((metadata?.transcript as unknown[]) ?? []).length > 0,
  ).length;

/** Runs `/delete --all confirm` and returns what it printed. `stop` ends it where the session files would be removed. */
async function deleteAll(memory: MemoryStore, options: { json?: true; stop?: true } = {}) {
  const record = (await sessions.list()).find(
    ({ metadata }) => metadata?.chatSessionId === "chat-now",
  )!;
  let written = "";
  await createSessionLifecycleSlashCommands({
    io: { stdout: { write: (text: string) => ((written += text), true) } },
    json: false,
    sessionStore: sessions,
    agent: AGENT,
    sessionId: "chat-now",
    projectId: "app",
    workspaceRoot: root,
    args: ["--memory-store", file],
    sessionRecordId: record.id,
    history: [],
    memory,
    afterArchive: async () => undefined,
    afterDelete: async () => {
      if (options.stop) throw new Error("stopped here");
      await sessions.update(record.id, { metadata: { ...record.metadata, transcript: [] } });
      return true;
    },
    afterResume: async () => undefined,
  })
    .find(({ name }) => name === "/delete")!
    .run(`/delete --all confirm${options.json ? " --json" : ""}`, {});
  return written;
}
/** How often a memory file is written. */
const countWrites = () =>
  vi.spyOn(FileMemoryStore.prototype as unknown as { flush: () => Promise<void> }, "flush");

it("finds a deleted text in the log as a part of a value, and a short one only as a whole value", () => {
  const values = new Set([
    "the note says: call Ana at noon",
    "yes",
    "a long value, yes",
    "call Bo",
  ]);
  const texts = ["call Ana at noon", "call Ana at night", "yes", "note", "call Bo"];
  expect([...textsHeldIn(values, texts)].sort()).toEqual(["call Ana at noon", "call Bo", "yes"]);
});

describe("/delete --all in a memory file", () => {
  it("writes the file once for 500 memories, and keeps those of another owner", {
    timeout: 240_000,
  }, async () => {
    const memory = new FileMemoryStore(file);
    for (let index = 0; index < 500; index += 1) await turn(memory, index);
    await turn(memory, 1, { ownerId: "bob", sessionId: "chat-bob", content: "a turn of bob" });
    await fact(memory, "org", "a fact of acme");
    const writes = countWrites();
    const receipt = await deleteAll(memory);
    expect(writes.mock.calls.length).toBeLessThanOrEqual(2);
    expect(receipt).toContain("2/2 sessions cleared and 500/500 memory records erased");
    expect(await onDisk()).toEqual({
      contents: ["a fact of acme", "a turn of bob"],
      textInLog: false,
    });
  });

  it("keeps every memory and session when the write fails, says so, and finishes when it runs again", async () => {
    const memory = new FileMemoryStore(file);
    for (let index = 0; index < 6; index += 1) await turn(memory, index);
    const writes = countWrites().mockRejectedValue(new Error("no space left"));
    const receipt = await deleteAll(memory);
    expect(receipt).toContain("Stopped: 6 of 6 memory records are still there");
    expect(receipt).toContain("every session and prompt is kept. Run /delete --all confirm again.");
    expect(receipt).toContain("Still there: 6 memory records in memory.json");
    expect(JSON.parse(await deleteAll(memory, { json: true })).delete).toMatchObject({
      ok: false,
      reason: "memory_not_deleted",
      memoryDeleted: 0,
      sessionsCleared: 0,
    });
    writes.mockRestore();
    expect((await onDisk()).contents).toHaveLength(6);
    expect(await savedSessions()).toBe(2);
    expect(await deleteAll(memory)).toContain("2/2 sessions cleared and 6/6 memory records erased");
    expect(await onDisk()).toEqual({ contents: [], textInLog: false });
    expect(await savedSessions()).toBe(0);
  });

  it("finishes the sessions when a first run stopped after the memories", async () => {
    const memory = new FileMemoryStore(file);
    for (let index = 0; index < 4; index += 1) await turn(memory, index);
    await expect(deleteAll(memory, { stop: true })).rejects.toThrow("stopped here");
    expect((await onDisk()).contents).toEqual([]);
    expect(await savedSessions(), "the sessions say whose turns the memories were").toBe(2);
    expect(await deleteAll(memory)).toContain("2/2 sessions cleared");
    expect(await savedSessions()).toBe(0);
  });

  /** A turn as the chat writes it: a store of the chat names it in the log without its text. */
  const automaticTurn = (memory: MemoryStore, index: number, fields = {}) =>
    turn(memory, index, {
      metadata: { runId: `run-${index}`, turnRole: "user", omegaAutomaticWrite: true },
      ...fields,
    });
  const putEntries = async (memory: FileMemoryStore) => {
    const entries = (await memory.listOperations()).filter(({ kind }) => kind === "record.put");
    const withText = entries.filter(({ after }) => JSON.stringify(after).includes(TEXT)).length;
    return { withText, withoutText: entries.length - withText };
  };

  it("erases turns whose log entries hold their text and turns whose entries do not, in one write", async () => {
    const before = new FileMemoryStore(file, { graph: true });
    for (let index = 0; index < 4; index += 1) await automaticTurn(before, index);
    const memory = createChatMemoryStore(file, {});
    for (let index = 4; index < 10; index += 1) await automaticTurn(memory, index);
    await automaticTurn(memory, 1, {
      ownerId: "bob",
      sessionId: "chat-bob",
      content: "a turn of bob",
    });
    expect(await putEntries(memory), "the log holds both kinds").toEqual({
      withText: 4,
      withoutText: 7,
    });
    const writes = countWrites();
    const receipt = await deleteAll(memory);
    expect(writes.mock.calls.length).toBeLessThanOrEqual(2);
    expect(receipt).toContain("2/2 sessions cleared and 10/10 memory records erased");
    expect(receipt).not.toContain("could not be verified");
    expect(receipt).not.toContain("Still there");
    expect(await onDisk()).toEqual({ contents: ["a turn of bob"], textInLog: false });
  });
});

describe("/delete --all in a chat with memory backends", () => {
  it.each([
    ["the project's facts", ["workspace"] as const, "memory.json"],
    ["the organisation's facts", ["org"] as const, "mine.json"],
  ])(
    "leaves no deleted text in the log of any file, with %s in a file of their own",
    async (_name, scopes, sharedIn) => {
      const memory = routed({ scopes: [...scopes] });
      await fact(memory, "workspace", `fact ${TEXT}`);
      await fact(memory, "org", "a fact of acme");
      await turn(memory, 0);
      const receipt = await deleteAll(memory);
      expect(receipt).toContain("2/2 memory records erased");
      expect(receipt).not.toContain("could not be verified");
      expect(receipt).toContain("1 shared organisation fact is kept.");
      expect(receipt).toContain(`both with --store ${sharedIn}.`);
      const own = await onDisk(),
        other = await onDisk(path.join(root, "mine.json"));
      expect([own.textInLog, other.textInLog]).toEqual([false, false]);
      expect([...own.contents, ...other.contents]).toEqual(["a fact of acme"]);
    },
  );

  it("names the file whose log still holds a deleted text", async () => {
    const memory = routed({ scopes: ["workspace"] });
    await fact(memory, "workspace", `fact ${TEXT}`);
    const list = FileMemoryStore.prototype.listOperations;
    vi.spyOn(FileMemoryStore.prototype, "listOperations").mockImplementation(async function (
      this: FileMemoryStore,
      ...args
    ) {
      const operations = await list.apply(this, args);
      return operations.map((operation) =>
        operation.kind === "record.put"
          ? { ...operation, after: { content: `fact ${TEXT}` } }
          : operation,
      );
    });
    const result = JSON.parse(await deleteAll(memory, { json: true })).delete;
    expect(result.ok).toBe(false);
    expect(result.memoryNotes).toEqual([
      "1 of the erased memory records could not be verified: the log of mine.json still holds the text.",
    ]);
  });

  it("deletes nothing when one of the files cannot be read", async () => {
    const memory = routed({ scopes: ["workspace"] });
    await fact(memory, "workspace", `fact ${TEXT}`);
    await turn(memory, 0);
    const mine = path.join(root, "mine.json"),
      text = await readFile(mine, "utf8");
    await writeFile(mine, "{ not a memory file");
    const receipt = await deleteAll(routed({ scopes: ["workspace"] }));
    expect(receipt).toMatch(/nothing was deleted/iu);
    expect((await onDisk()).contents).toHaveLength(1);
    expect(await savedSessions()).toBe(2);
    await writeFile(mine, text);
    expect(await deleteAll(routed({ scopes: ["workspace"] }))).toContain(
      "2/2 memory records erased",
    );
  });
});

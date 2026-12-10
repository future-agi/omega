import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileMemoryStore,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type AgentSpec,
  type MemoryQuery,
  type MemoryRecord,
  type MemoryStore,
  type Message
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadSessionTranscript } from "./session-controls.js";
import {
  CHECKPOINT_SOURCE_METADATA_KEY,
  CHECKPOINT_SOURCE_METADATA_VALUE,
  checkpointCompletedTurn,
  type CompletedTurnCheckpointInput
} from "./turn-checkpoint.js";

vi.mock("../connect/known-secret-values.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../connect/known-secret-values.js")>(),
  knownSecretValues: async () => []
}));

const agent: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "fixture", model: "fixture-model", tools: [] };
const question = "What was our Q3 revenue?";
const epoch = Date.parse("2026-01-01T00:00:00.000Z");
const marker = { [CHECKPOINT_SOURCE_METADATA_KEY]: CHECKPOINT_SOURCE_METADATA_VALUE };
const rawMetadata = { runId: "run-seed", sessionId: "session-a", projectId: "project-a", ...marker };
const dirs: string[] = [];
let tick = 0;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(epoch);
  tick = 0;
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function note(overrides: Partial<Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">> = {}) {
  return {
    scope: "workspace" as const, agentId: agent.id, workspaceId: "project-a",
    content: question, tags: ["conversation", "project"], importance: 0.4,
    ...overrides
  };
}

async function createTurn(memory: MemoryStore, sessionId = "session-a") {
  const sessionStore = new InMemoryDurableRunStore();
  const sessionRecord = await sessionStore.create({
    agent, input: { input: "fixture", sessionId, workspaceId: "project-a" },
    metadata: { chatSessionId: sessionId }
  });
  const history: Message[] = [];
  return {
    history, sessionStore, sessionRecord,
    complete(runId: string, overrides: Partial<CompletedTurnCheckpointInput> = {}) {
      vi.setSystemTime(epoch + ++tick * 1000);
      return checkpointCompletedTurn({
        history, sessionStore, sessionRecordId: sessionRecord.id, memory,
        agentId: agent.id, projectId: "project-a", sessionId, runId,
        transcriptUserContent: question, userInputForMemory: question, assistantContent: "fixture answer",
        ...overrides
      });
    }
  };
}

async function fileMemory() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-checkpoint-dedupe-"));
  dirs.push(dir);
  const file = path.join(dir, "chat-memory.json");
  const options = { graph: true, embedder: null, selector: null } as const;
  return { memory: new FileMemoryStore(file, options), reopen: () => new FileMemoryStore(file, options) };
}

async function seedCurated(memory: MemoryStore) {
  const lesson = await memory.put(note({
    kind: "procedural", content: "Q3 revenue must come from the ledger.",
    tags: ["learned", "lesson", "revenue"], importance: 0.9,
    metadata: { learningItemId: "fixture-lesson", status: "promoted" }
  }));
  const convention = await memory.put(note({
    kind: "procedural", content: "Always cite the ledger for Q3 revenue.",
    tags: ["convention", "learned", "project", "cite", "ledger", "revenue"], importance: 0.8,
    metadata: {
      learned: true, via: "command", projectId: "project-a", sessionId: "session-seed",
      sourceRunId: "run-seed", gateId: "fixture-gate", gateFingerprint: "fixture-fingerprint",
      gateDecision: "promote", gateProtocol: "fixture-protocol"
    }
  }));
  return { lesson, convention };
}

const recall: MemoryQuery = {
  text: question, scopes: ["session", "workspace"], agentId: agent.id,
  workspaceId: "project-a", sessionId: "session-recall", limit: 8
};

function recordOrder(a: MemoryRecord, b: MemoryRecord): number {
  return Date.parse(a.createdAt) - Date.parse(b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

describe("completed-turn checkpoint copies", () => {
  it("T1 keeps one copy of a repeated checkpoint note across sessions", async () => {
    const memory = new InMemoryMemoryStore();
    const puts = vi.spyOn(memory, "put");
    const turns = [await createTurn(memory, "session-a"), await createTurn(memory, "session-b")];
    const records: MemoryRecord[] = [];
    for (let i = 1; i <= 20; i += 1) {
      const result = await turns[(i - 1) % 2]!.complete(`run-${i}`);
      const saved = await puts.mock.results[i - 1]!.value;
      expect(result).toEqual({ memoryRecorded: true, memorySkipped: false, record: saved });
      expect(result.record).toBe(saved);
      records.push(saved);
    }
    expect(new Set(records.map((record) => record.id)).size).toBe(20);
    expect(await memory.list("workspace")).toEqual([records[19]]);
    expect(records[19]?.metadata?.runId).toBe("run-20");
  });

  it("T2 keeps the lesson and convention in the eight recalled records", async () => {
    const { memory, reopen } = await fileMemory();
    const { lesson, convention } = await seedCurated(memory);
    const turn = await createTurn(memory);
    for (let i = 1; i <= 20; i += 1) await turn.complete(`run-${i}`);
    const reloaded = reopen();
    expect(await reloaded.list("workspace")).toHaveLength(3);
    const ids = (await reloaded.search(recall)).map((hit) => hit.record.id);
    expect(ids).toContain(lesson.id);
    expect(ids).toContain(convention.id);
  });

  it("T2-control fills the eight recall slots with unmarked raw copies", async () => {
    const { memory, reopen } = await fileMemory();
    const { lesson } = await seedCurated(memory);
    for (let i = 1; i <= 20; i += 1) {
      vi.setSystemTime(epoch + i * 1000);
      await memory.put(note({ metadata: { runId: `run-${i}`, sessionId: "session-a", projectId: "project-a" } }));
    }
    const results = await reopen().search(recall);
    expect(results).toHaveLength(8);
    expect(results.map((hit) => hit.record.id)).not.toContain(lesson.id);
    expect(results.every((hit) => hit.record.content === question)).toBe(true);
  });

  it("T3 preserves unmarked identical notes and slash-remember facts", async () => {
    const memory = new InMemoryMemoryStore();
    const legacy = await memory.put(note({ metadata: { runId: "legacy", sessionId: "session-a", projectId: "project-a" } }));
    const remembered = await memory.put(note({ tags: ["user-fact", "conversation"], importance: 0.9, metadata: { via: "slash-remember", sessionId: "session-a" } }));
    const turn = await createTurn(memory);
    await turn.complete("run-1");
    const result = await turn.complete("run-2");
    expect(await memory.list("workspace")).toEqual([legacy, remembered, result.record]);
  });

  it("T4 preserves marked notes with different tags or tag order", async () => {
    const memory = new InMemoryMemoryStore();
    const singleTag = await memory.put(note({ tags: ["conversation"], metadata: rawMetadata }));
    const reversed = await memory.put(note({ tags: ["project", "conversation"], metadata: rawMetadata }));
    const turn = await createTurn(memory);
    await turn.complete("run-1");
    const result = await turn.complete("run-2");
    expect(await memory.list("workspace")).toEqual([singleTag, reversed, result.record]);
  });

  it("T5 preserves marked notes for another workspace or agent", async () => {
    const memory = new InMemoryMemoryStore();
    const workspace = await memory.put(note({ workspaceId: "project-b", metadata: rawMetadata }));
    const otherAgent = await memory.put(note({ agentId: "other-agent", metadata: rawMetadata }));
    const turn = await createTurn(memory);
    await turn.complete("run-1");
    const result = await turn.complete("run-2");
    expect(await memory.list("workspace")).toEqual([workspace, otherAgent, result.record]);
  });

  it("T6 keeps the maximum timestamp-id record during concurrent checkpoints", async () => {
    const memory = new InMemoryMemoryStore();
    const a = await createTurn(memory, "session-a");
    const b = await createTurn(memory, "session-b");
    const results = await Promise.all([a.complete("run-a"), b.complete("run-b")]);
    expect(results.every((result) => result.memoryRecorded)).toBe(true);
    const records = results.map((result) => result.record!).sort(recordOrder);
    expect(await memory.list("workspace")).toEqual([records[1]]);
  });

  it("T6 keeps a future record returned by list while deleting an old copy", async () => {
    const memory = new InMemoryMemoryStore();
    const old = await memory.put(note({ metadata: rawMetadata }));
    const originalList = memory.list.bind(memory);
    const future: MemoryRecord = { ...old, id: "future-copy", createdAt: "2100-01-01T00:00:00.000Z" };
    vi.spyOn(memory, "list").mockImplementation(async () => [...await originalList("workspace"), future]);
    const deletes = vi.spyOn(memory, "delete");
    const result = await (await createTurn(memory)).complete("run-1");
    expect(result.memoryRecorded).toBe(true);
    expect(deletes.mock.calls.map(([id]) => id)).toEqual([old.id, result.record!.id]);
    expect(deletes).not.toHaveBeenCalledWith(future.id);
  });

  it("T7 preserves the successful result and transcript when list throws", async () => {
    const memory = new InMemoryMemoryStore();
    const puts = vi.spyOn(memory, "put");
    const lists = vi.spyOn(memory, "list").mockRejectedValue(new Error("fixture-list"));
    const turn = await createTurn(memory);
    const result = await turn.complete("run-1");
    const saved = await puts.mock.results[0]!.value;
    expect(lists).toHaveBeenCalledWith("workspace", { identity: saved });
    expect(result).toEqual({ memoryRecorded: true, memorySkipped: false, record: saved });
    expect(result.record).toBe(saved);
    expect(await loadSessionTranscript(turn.sessionStore, "session-a")).toEqual({
      ok: true, history: turn.history, recordId: turn.sessionRecord.id, taskTreeReceipts: []
    });
  });

  it("T7 attempts each deletion even when one deletion throws", async () => {
    const memory = new InMemoryMemoryStore();
    const old: MemoryRecord[] = [];
    for (let i = 0; i < 3; i += 1) old.push(await memory.put(note({ metadata: rawMetadata })));
    const originalDelete = memory.delete.bind(memory);
    const deletes = vi.spyOn(memory, "delete").mockImplementation(async (id) => {
      if (id === old[0]!.id) throw new Error("fixture-delete");
      return originalDelete(id);
    });
    const puts = vi.spyOn(memory, "put");
    const result = await (await createTurn(memory)).complete("run-1");
    const saved = await puts.mock.results[0]!.value;
    expect(deletes.mock.calls.map(([id]) => id)).toEqual(old.map((record) => record.id));
    expect(result).toEqual({ memoryRecorded: true, memorySkipped: false, record: saved });
    expect(result.record).toBe(saved);
    expect(await memory.list("workspace")).toEqual([old[0], saved]);
  });

  it("T8 keeps distinct content bytes and skips memory operations for corrections", async () => {
    const memory = new InMemoryMemoryStore();
    const puts = vi.spyOn(memory, "put");
    const lists = vi.spyOn(memory, "list");
    const deletes = vi.spyOn(memory, "delete");
    const turn = await createTurn(memory);
    const lines = ["note", "Note", "note "];
    for (const line of lines) await turn.complete(line, { userInputForMemory: line });
    expect(lists).toHaveBeenCalledTimes(3);
    expect((await memory.list("workspace")).map((record) => record.content)).toEqual(lines);
    puts.mockClear(); lists.mockClear(); deletes.mockClear();
    expect(await turn.complete("correction", { correction: {} })).toEqual({ memoryRecorded: false, memorySkipped: true });
    expect(puts).not.toHaveBeenCalled();
    expect(lists).not.toHaveBeenCalled();
    expect(deletes).not.toHaveBeenCalled();
  });

  it("T9 writes the checkpoint shape with its source marker", async () => {
    const memory = new InMemoryMemoryStore();
    const result = await (await createTurn(memory)).complete("run-1");
    expect(result.record).toEqual({
      ...note(), id: expect.any(String),
      createdAt: new Date(epoch + 1000).toISOString(), updatedAt: new Date(epoch + 1000).toISOString(),
      metadata: { runId: "run-1", sessionId: "session-a", projectId: "project-a", ...marker }
    });
    expect(CHECKPOINT_SOURCE_METADATA_KEY).toBe("checkpointSource");
    expect(CHECKPOINT_SOURCE_METADATA_VALUE).toBe("omega-chat/turn-checkpoint");
  });

  it("T10 deduplicates the stored masked content without retaining the raw secret", async () => {
    const { memory, reopen } = await fileMemory();
    const secret = `ghp_${"a".repeat(36)}`;
    const email = "person@example.com";
    const line = `Contact ${email} about ${secret}`;
    const turn = await createTurn(memory);
    const first = await turn.complete("run-1", { userInputForMemory: line });
    const second = await turn.complete("run-2", { userInputForMemory: line });
    expect(first.memoryRecorded).toBe(true);
    expect(second.memoryRecorded).toBe(true);
    expect(second.record?.content).toBe(first.record?.content);
    expect(second.record?.content).not.toContain(email);
    const records = await reopen().list("workspace");
    expect(records).toEqual([second.record]);
    expect(JSON.stringify(records)).not.toContain(secret);
    expect(JSON.stringify(records)).not.toContain(email);
  });

  it("keeps records without valid timestamps or the exact marker", async () => {
    const memory = new InMemoryMemoryStore();
    const old = await memory.put(note({ metadata: rawMetadata }));
    const candidates: MemoryRecord[] = [
      { ...old, id: "invalid-time", createdAt: "not-a-date" },
      { ...old, id: "other-marker", metadata: { ...rawMetadata, [CHECKPOINT_SOURCE_METADATA_KEY]: "other-source" } },
      { ...old, id: "other-scope", scope: "agent" }
    ];
    const list = memory.list.bind(memory);
    vi.spyOn(memory, "list").mockImplementation(async () => [...await list("workspace"), ...candidates]);
    const deletes = vi.spyOn(memory, "delete");
    await (await createTurn(memory)).complete("run-1");
    expect(deletes.mock.calls.map(([id]) => id)).toEqual([old.id]);
  });

  it("skips cleanup if put returns no marker or an invalid timestamp", async () => {
    for (const dropMarker of [true, false]) {
      const memory = new InMemoryMemoryStore();
      const put = memory.put.bind(memory);
      vi.spyOn(memory, "put").mockImplementation(async (input) => {
        const saved = await put(input);
        return dropMarker ? { ...saved, metadata: {} } : { ...saved, createdAt: "not-a-date" };
      });
      const lists = vi.spyOn(memory, "list");
      const deletes = vi.spyOn(memory, "delete");
      const result = await (await createTurn(memory)).complete("run-1");
      expect(result.memoryRecorded).toBe(true);
      expect(lists).not.toHaveBeenCalled();
      expect(deletes).not.toHaveBeenCalled();
    }
  });
});

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileMemoryStore,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  applyMemoryConsolidationReceipt,
  createMemoryConsolidationPlanFromBundle,
  createMemoryConsolidationReceipt,
  type AgentSpec,
  type MemoryRecord,
  type MemoryStore,
  type Message
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkpointCompletedTurn } from "./turn-checkpoint.js";

vi.mock("../connect/known-secret-values.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../connect/known-secret-values.js")>(),
  knownSecretValues: async () => []
}));

const agent: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "fixture", model: "fixture-model", tools: [] };
const question = "What was our Q3 revenue?";
const epoch = Date.parse("2026-01-01T00:00:00.000Z");
const dirs: string[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(epoch);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function createTurn(memory: MemoryStore, content = question) {
  const sessionStore = new InMemoryDurableRunStore();
  const sessionId = "session-a";
  const sessionRecord = await sessionStore.create({
    agent, input: { input: "fixture", sessionId, workspaceId: "project-a" },
    metadata: { chatSessionId: sessionId }
  });
  const history: Message[] = [];
  return {
    complete(runId: string, at = epoch) {
      vi.setSystemTime(at);
      return checkpointCompletedTurn({
        history, sessionStore, sessionRecordId: sessionRecord.id, memory,
        agentId: agent.id, projectId: "project-a", sessionId, runId,
        transcriptUserContent: content, userInputForMemory: content, assistantContent: "fixture answer"
      });
    }
  };
}

async function fileStores() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-checkpoint-order-"));
  dirs.push(dir);
  const file = path.join(dir, "chat-memory.json");
  const open = () => new FileMemoryStore(file, { graph: true, embedder: null, selector: null });
  return { a: open(), b: open(), open };
}

describe("checkpoint ordering and raw-note eligibility", () => {
  it("R2-T1 keeps the maximum across twenty tied-time descending-id puts", async () => {
    const memory = new InMemoryMemoryStore();
    let writes = 0;
    // The public insertion seam lets this wrapper assign ids without private-map mutation.
    // Its clock is Date, held constant here; this fixture's clean content needs no masking.
    const puts = vi.spyOn(memory, "put").mockImplementation((input) => memory.applyConsolidationWrite({
      ...input, id: `copy-${String(20 - writes++).padStart(2, "0")}`
    }));
    const turn = await createTurn(memory);
    const records: MemoryRecord[] = [];
    for (let i = 1; i <= 20; i += 1) {
      const result = await turn.complete(`run-${i}`);
      const saved = await puts.mock.results[i - 1]!.value;
      expect(result).toEqual({ memoryRecorded: true, memorySkipped: false, record: saved });
      expect(result.record).toBe(saved);
      records.push(saved);
      expect(await memory.list("workspace")).toEqual([records[0]]);
    }
    expect(records.map((record) => record.id)).toEqual(Array.from({ length: 20 }, (_, i) => `copy-${String(20 - i).padStart(2, "0")}`));
    expect(new Set(records.map((record) => record.createdAt))).toEqual(new Set([new Date(epoch).toISOString()]));
    expect(records[0]?.metadata?.runId).toBe("run-1");
  });

  it("R2-T2 retires a clock-rollback put while returning that turn's own record", async () => {
    const memory = new InMemoryMemoryStore();
    const puts = vi.spyOn(memory, "put");
    const deletes = vi.spyOn(memory, "delete");
    const turn = await createTurn(memory);
    const first = await turn.complete("run-1", epoch + 1000);
    const second = await turn.complete("run-2", epoch);
    const saved = await puts.mock.results[1]!.value;
    expect(Date.parse(saved.createdAt)).toBeLessThan(Date.parse(first.record!.createdAt));
    expect(second).toEqual({ memoryRecorded: true, memorySkipped: false, record: saved });
    expect(second.record).toBe(saved);
    expect(deletes.mock.calls.map(([id]) => id)).toEqual([saved.id]);
    expect(await memory.list("workspace")).toEqual([first.record]);
  });

  it("R2-T3 retires a lower-order publication after another file store completed cleanup", async () => {
    const { a, b, open } = await fileStores();
    const listsA = vi.spyOn(a, "list");
    const putsB = vi.spyOn(b, "put");
    const deletesB = vi.spyOn(b, "delete");
    const turnA = await createTurn(a);
    const turnB = await createTurn(b);
    const first = await turnA.complete("run-a", epoch + 2000);
    expect(first.memoryRecorded).toBe(true);
    expect(listsA).toHaveBeenCalledWith("workspace", { identity: first.record });
    expect(putsB).not.toHaveBeenCalled();
    expect(await open().list("workspace")).toEqual([first.record]);
    // A's entire checkpoint has settled before B publishes its lower timestamp.
    const second = await turnB.complete("run-b", epoch + 1000);
    const saved = await putsB.mock.results[0]!.value;
    expect(second).toEqual({ memoryRecorded: true, memorySkipped: false, record: saved });
    expect(second.record).toBe(saved);
    expect(Date.parse(saved.createdAt)).toBeLessThan(Date.parse(first.record!.createdAt));
    expect(deletesB.mock.calls.map(([id]) => id)).toEqual([saved.id]);
    expect(await open().list("workspace")).toEqual([first.record]);
    expect(await a.list("workspace")).toEqual([first.record]);
  });

  it("R2-T4 preserves a real in-place procedural promotion and its history", async () => {
    const { a: memory, open } = await fileStores();
    const turn = await createTurn(memory, "Before publishing revenue, verify ledger totals.");
    const first = await turn.complete("run-1");
    expect(first.memoryRecorded).toBe(true);
    const sourceBundle = await memory.exportSnapshot();
    const now = new Date(epoch + 1000).toISOString();
    const plan = createMemoryConsolidationPlanFromBundle(sourceBundle, { now });
    const action = plan.actions.find((entry) => entry.proposedMutation?.kind === "promote_record_kind");
    expect(action?.proposedMutation).toEqual({
      kind: "promote_record_kind", recordId: first.record!.id,
      fromKind: "working", toKind: "procedural", preserveProvenance: true
    });
    const receipt = createMemoryConsolidationReceipt(plan, {
      now, actorId: "fixture-actor", reviewerId: "fixture-reviewer",
      reviewStatus: "approved", reviewEvidenceRefs: ["fixture:review"]
    });
    expect(receipt.status).toBe("ready");
    // This unit fixture uses the public optional-rehearsal mode, not a provider or private mutation.
    const applied = await applyMemoryConsolidationReceipt({
      memory, sourceBundle, receipt, now, mode: "apply", requireRehearsal: false
    });
    expect(applied.status).toBe("applied");
    expect(applied.changedRecordIds).toContain(first.record!.id);
    const promoted = (await open().list("workspace")).find((record) => record.id === first.record!.id)!;
    expect(promoted).toEqual({
      ...first.record, kind: "procedural", updatedAt: now,
      metadata: {
        ...first.record!.metadata,
        memoryConsolidation: {
          lastAppliedAt: now, lastReceiptId: receipt.id, lastActionId: action!.id,
          mutationKind: "promote_record_kind", previousKind: "working", currentKind: "procedural",
          preserveProvenance: true, appliedReceiptIds: [receipt.id]
        }
      }
    });
    const deletes = vi.spyOn(memory, "delete");
    const second = await turn.complete("run-2", epoch + 2000);
    expect(second.memoryRecorded).toBe(true);
    expect(second.record?.kind).toBeUndefined();
    const records = await open().list("workspace");
    expect(records).toHaveLength(2);
    expect(records).toEqual(expect.arrayContaining([promoted, second.record]));
    expect(deletes).not.toHaveBeenCalled();
  });

  it("R2-T5 preserves a marked note with one extra metadata key", async () => {
    const memory = new InMemoryMemoryStore();
    const turn = await createTurn(memory);
    const first = await turn.complete("run-1");
    const curated = await memory.applyConsolidationWrite({
      ...first.record!, metadata: { ...first.record!.metadata, fixtureCuration: true }
    });
    const second = await turn.complete("run-2", epoch + 1000);
    expect(second.memoryRecorded).toBe(true);
    expect(await memory.list("workspace")).toEqual([curated, second.record]);
  });

  it("rejects each non-raw shape independently and compares metadata as a key set", async () => {
    const memory = new InMemoryMemoryStore();
    const turn = await createTurn(memory);
    const first = await turn.complete("run-1");
    const old = first.record!;
    const protectedRecords: MemoryRecord[] = [
      { ...old, id: "kind", kind: "procedural" },
      { ...old, id: "importance", importance: 0.9 },
      { ...old, id: "extra-key", metadata: { ...old.metadata, fixtureCuration: true } },
      { ...old, id: "missing-key", metadata: { checkpointSource: "omega-chat/turn-checkpoint", runId: "seed", projectId: "project-a" } },
      { ...old, id: "session", sessionId: "session-other" },
      { ...old, id: "owner", ownerId: "owner-a" },
      { ...old, id: "org", orgId: "org-a" },
      Object.defineProperty({ ...old, id: "own-undefined" }, "sessionId", { value: undefined, enumerable: true })
    ];
    const reordered: MemoryRecord = { ...old, id: "key-order", metadata: Object.fromEntries(Object.entries(old.metadata!).reverse()) };
    const list = memory.list.bind(memory);
    vi.spyOn(memory, "list").mockImplementation(async () => [...await list("workspace"), ...protectedRecords, reordered]);
    const deletes = vi.spyOn(memory, "delete");
    const second = await turn.complete("run-2", epoch + 1000);
    expect(second.memoryRecorded).toBe(true);
    expect(deletes.mock.calls.map(([id]) => id)).toEqual([old.id, reordered.id]);
    expect(await list("workspace")).toEqual([second.record]);
  });

  it("skips all cleanup when the returned write has an unexpected raw-note shape", async () => {
    const changes: Partial<MemoryRecord>[] = [
      { kind: "procedural" }, { importance: 0.9 },
      { sessionId: "session-a" }, { ownerId: "owner-a" }, { orgId: "org-a" },
      { tags: ["conversation"] }
    ];
    for (const change of [...changes, "extra-key", "missing-key", "own-undefined"] as const) {
      const memory = new InMemoryMemoryStore();
      const put = memory.put.bind(memory);
      vi.spyOn(memory, "put").mockImplementation(async (input) => {
        const saved = await put(input);
        if (change === "extra-key") return { ...saved, metadata: { ...saved.metadata, unexpectedStamp: true } };
        if (change === "missing-key") return { ...saved, metadata: { checkpointSource: "omega-chat/turn-checkpoint" } };
        if (change === "own-undefined") return Object.defineProperty({ ...saved }, "sessionId", { value: undefined, enumerable: true });
        return { ...saved, ...change };
      });
      const lists = vi.spyOn(memory, "list");
      const deletes = vi.spyOn(memory, "delete");
      const result = await (await createTurn(memory)).complete("run-1");
      expect(result.memoryRecorded).toBe(true);
      expect(lists).not.toHaveBeenCalled();
      expect(deletes).not.toHaveBeenCalled();
    }
  });

  it("includes its own lower-order write when list omits that write", async () => {
    const memory = new InMemoryMemoryStore();
    const turn = await createTurn(memory);
    const first = await turn.complete("run-1", epoch + 1000);
    vi.spyOn(memory, "list").mockResolvedValue([first.record!]);
    const deletes = vi.spyOn(memory, "delete");
    const second = await turn.complete("run-2", epoch);
    expect(second.memoryRecorded).toBe(true);
    expect(deletes.mock.calls.map(([id]) => id)).toEqual([second.record!.id]);
  });
});

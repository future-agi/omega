import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type AgentSpec,
  type MemoryRecord,
  type MemoryStore,
  type Message
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHECKPOINT_SOURCE_METADATA_KEY,
  CHECKPOINT_SOURCE_METADATA_VALUE,
  checkpointCompletedTurn
} from "./turn-checkpoint.js";

vi.mock("../connect/known-secret-values.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../connect/known-secret-values.js")>(),
  knownSecretValues: async () => []
}));

const agent: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "fixture", model: "fixture-model", tools: [] };
const question = "What was our Q3 revenue?";
const epoch = Date.parse("2026-01-01T00:00:00.000Z");
const rawMetadata = {
  runId: "run-seed", sessionId: "session-a", projectId: "project-a",
  [CHECKPOINT_SOURCE_METADATA_KEY]: CHECKPOINT_SOURCE_METADATA_VALUE
};
const own = <K extends keyof MemoryRecord>(record: MemoryRecord, key: K): MemoryRecord[K] | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(epoch);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function note(overrides: Partial<Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">> = {}) {
  return {
    scope: "workspace" as const, agentId: "omega-chat", workspaceId: "project-a",
    content: question, tags: ["conversation", "project"], importance: 0.4, ...overrides
  };
}

async function createTurn(memory: MemoryStore) {
  const sessionStore = new InMemoryDurableRunStore();
  const sessionId = "session-a";
  const sessionRecord = await sessionStore.create({
    agent, input: { input: "fixture", sessionId, workspaceId: "project-a" },
    metadata: { chatSessionId: sessionId }
  });
  const history: Message[] = [];
  return {
    complete() {
      vi.setSystemTime(epoch + 1000);
      return checkpointCompletedTurn({
        history, sessionStore, sessionRecordId: Object.hasOwn(sessionRecord, "id") ? sessionRecord.id : "missing",
        memory, agentId: "omega-chat", projectId: "project-a", sessionId, runId: "run-1",
        transcriptUserContent: question, userInputForMemory: question, assistantContent: "fixture answer"
      });
    }
  };
}

// Only the wrapper's view has a prototype; the stored record and global prototypes stay untouched.
function inherited(record: MemoryRecord, keys: readonly (keyof MemoryRecord)[], values: Partial<MemoryRecord> = {}): MemoryRecord {
  const view = { ...record };
  const prototype = {};
  for (const key of keys) {
    Object.defineProperty(prototype, key, { value: Object.hasOwn(values, key) ? values[key] : own(record, key), enumerable: true });
    Reflect.deleteProperty(view, key);
  }
  return Object.setPrototypeOf(view, prototype);
}

describe("checkpoint own-field eligibility", () => {
  it("R4-T1 preserves inherited metadata and tenant views while retiring an own marked copy", async () => {
    const memory = new InMemoryMemoryStore();
    const legacy = await memory.put(note());
    const tenant = await memory.put(note({ metadata: rawMetadata }));
    const duplicate = await memory.put(note({ metadata: rawMetadata }));
    expect(Object.hasOwn(legacy, "metadata")).toBe(false);
    const metadataView = inherited(legacy, ["metadata"], { metadata: rawMetadata });
    const tenantView = inherited(tenant, ["agentId", "workspaceId"], { agentId: "other-agent", workspaceId: "project-b" });
    expect(Object.hasOwn(metadataView, "metadata")).toBe(false);
    expect(Object.hasOwn(tenantView, "agentId")).toBe(false);
    expect(Object.hasOwn(tenantView, "workspaceId")).toBe(false);
    const list = memory.list.bind(memory);
    vi.spyOn(memory, "list").mockImplementation(async () => (await list("workspace")).map((record) =>
      own(record, "id") === own(legacy, "id") ? metadataView : own(record, "id") === own(tenant, "id") ? tenantView : record));
    const deletes = vi.spyOn(memory, "delete");
    const result = await (await createTurn(memory)).complete();
    expect(result.memoryRecorded).toBe(true);
    expect(deletes.mock.calls.map(([id]) => id)).toEqual([own(duplicate, "id")]);
    expect(deletes).not.toHaveBeenCalledWith(own(legacy, "id"));
    expect(deletes).not.toHaveBeenCalledWith(own(tenant, "id"));
    expect(await list("workspace")).toEqual([legacy, tenant, result.record]);
  });

  it.each(["metadata", "agentId", "workspaceId"] as const)("R4-T2 skips cleanup when put and a candidate inherit %s", async (key) => {
    const memory = new InMemoryMemoryStore();
    const old = await memory.put(note({ metadata: rawMetadata }));
    const put = memory.put.bind(memory);
    const puts = vi.spyOn(memory, "put").mockImplementation(async (input) => inherited(await put(input), [key]));
    const list = memory.list.bind(memory);
    const lists = vi.spyOn(memory, "list").mockResolvedValue([inherited(old, [key])]);
    const deletes = vi.spyOn(memory, "delete");
    const result = await (await createTurn(memory)).complete();
    const saved: MemoryRecord = await puts.mock.results[0]!.value;
    expect(Object.hasOwn(saved, key)).toBe(false);
    expect(result).toEqual({ memoryRecorded: true, memorySkipped: false, record: saved });
    expect(result.record).toBe(saved);
    expect(lists).not.toHaveBeenCalled();
    expect(deletes).not.toHaveBeenCalled();
    expect(await list("workspace")).toHaveLength(2);
  });

  it("R4-T3 protects invalid metadata carriers and an inherited marker without stopping a valid retirement", async () => {
    const memory = new InMemoryMemoryStore();
    const old = await memory.put(note({ metadata: rawMetadata }));
    const inheritedMarker = Object.assign(Object.create({ [CHECKPOINT_SOURCE_METADATA_KEY]: CHECKPOINT_SOURCE_METADATA_VALUE }), {
      runId: "run-seed", sessionId: "session-a", projectId: "project-a"
    });
    const metadataValues: unknown[] = [null, undefined, "metadata", Object.assign([], rawMetadata), inheritedMarker];
    const protectedRecords = metadataValues.map((metadata, index) => ({ ...old, id: `metadata-${index}`, metadata }) as MemoryRecord);
    const list = memory.list.bind(memory);
    vi.spyOn(memory, "list").mockImplementation(async () => [...protectedRecords, ...await list("workspace")]);
    const deletes = vi.spyOn(memory, "delete");
    const result = await (await createTurn(memory)).complete();
    expect(result.memoryRecorded).toBe(true);
    expect(deletes.mock.calls.map(([id]) => id)).toEqual([own(old, "id")]);
    expect(await list("workspace")).toEqual([result.record]);
  });

  it("R4-T4 skips cleanup when the returned metadata carrier is not an object record", async () => {
    for (const metadata of [null, undefined, "metadata", Object.assign([], rawMetadata)]) {
      const memory = new InMemoryMemoryStore();
      await memory.put(note({ metadata: rawMetadata }));
      const put = memory.put.bind(memory);
      vi.spyOn(memory, "put").mockImplementation(async (input) => ({ ...await put(input), metadata }) as unknown as MemoryRecord);
      const lists = vi.spyOn(memory, "list");
      const deletes = vi.spyOn(memory, "delete");
      const result = await (await createTurn(memory)).complete();
      expect(result.memoryRecorded).toBe(true);
      expect(lists).not.toHaveBeenCalled();
      expect(deletes).not.toHaveBeenCalled();
      vi.restoreAllMocks();
    }
  });

  it("R4-T5 protects prototype-only required fields without stopping a valid retirement", async () => {
    const memory = new InMemoryMemoryStore();
    const old = await memory.put(note({ metadata: rawMetadata }));
    const keys = ["id", "createdAt", "scope", "agentId", "workspaceId", "content", "tags", "importance"] as const;
    const protectedRecords = keys.map((key) => inherited({ ...old, id: `inherited-${key}` }, [key]));
    const list = memory.list.bind(memory);
    vi.spyOn(memory, "list").mockImplementation(async () => [...protectedRecords, ...await list("workspace")]);
    const deletes = vi.spyOn(memory, "delete");
    const result = await (await createTurn(memory)).complete();
    expect(result.memoryRecorded).toBe(true);
    expect(deletes.mock.calls.map(([id]) => id)).toEqual([own(old, "id")]);
    expect(await list("workspace")).toEqual([result.record]);
  });
});

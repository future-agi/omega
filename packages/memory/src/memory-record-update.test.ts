import { mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import * as dispatchTimers from "node:timers/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  MEMORY_OPERATION_KINDS,
  MemoryWriteBlockedError,
  createMemorySnapshotBundle,
  type MemoryRecordUpdate,
  type MemoryStoreEmbeddingOptions
} from "./index.js";
import type { MemoryRecord } from "./types.js";
import { createBitemporalEnvelope } from "./temporal/index.js";
import type { MemoryLexicalRecall } from "./memory-lexical-recall.js";

// Native ESM timer exports are not configurable; mock the module while preserving real waits.
vi.mock("node:timers/promises", async (importOriginal) => {
  const timers = await importOriginal<typeof import("node:timers/promises")>();
  return { ...timers, setTimeout: vi.fn(timers.setTimeout) };
});

const dirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const options = { embedder: null, selector: null, graph: false } as const;
// Synthetic detector fixture, matching the existing put write-gate suite (not a credential).
const blockedToken = "ghp_" + "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
// Existing audit operations intentionally use the legacy serializer, which omits orgId.
const legacySnapshot = (record: MemoryRecord) => {
  const snapshot = { ...record };
  Reflect.deleteProperty(snapshot, "orgId");
  return snapshot;
};
const identity = { orgId: "org-a", ownerId: "owner-a" };
const otherIdentity = { orgId: "org-b", ownerId: "owner-a" };
const note = (content = "oldquartz") => ({
  scope: "user" as const,
  ...identity,
  kind: "semantic" as const,
  content,
  tags: ["original"],
  importance: 0.5,
  metadata: { source: "original" }
});

const factories = [
  {
    name: "in-memory",
    create: async (extra: MemoryStoreEmbeddingOptions = {}) => new InMemoryMemoryStore({ ...options, ...extra })
  },
  {
    name: "file",
    create: async (extra: MemoryStoreEmbeddingOptions = {}) => {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-record-update-"));
      dirs.push(dir);
      return new FileMemoryStore(path.join(dir, "memory.json"), { ...options, encryption: false, ...extra });
    }
  }
] as const;

async function rehomeAndDeleteWithBackwardClock(store: InMemoryMemoryStore | FileMemoryStore, redactContent = false) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-03T00:00:00.000Z"));
  const before = await store.put(note());
  const bundle = await store.exportSnapshot();
  vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  await store.restoreSnapshot(createMemorySnapshotBundle({
    ...bundle,
    records: bundle.records.map((record) => ({ ...record, orgId: otherIdentity.orgId }))
  }), { allowOrgRehome: true, actor: { userId: "administrator" } });
  await store.update(before.id, { content: "rehomed note" }, { identity: otherIdentity });
  vi.setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
  expect(await store.delete(before.id, { identity: otherIdentity, redactContent })).toBe(true);
  return before;
}

describe.each(factories)("record get/update/history: $name", ({ create }) => {
  it("update keeps id and createdAt, changes content, and advances updatedAt", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const store = await create();
    const before = await store.put(note());
    vi.setSystemTime(new Date("2026-01-01T00:00:01.000Z"));
    const after = await store.update(before.id, { content: "newtopaz" });
    expect(after).toMatchObject({ ...before, content: "newtopaz", updatedAt: "2026-01-01T00:00:01.000Z" });
    expect(after!.updatedAt > before.updatedAt).toBe(true);
    expect(await store.get(before.id)).toEqual(after);
  });

  it("search refreshes indexed text: finds new content and not old content", async () => {
    const store = await create();
    const before = await store.put(note());
    const query = (text: string) => ({ text, ...identity, scopes: ["user" as const], limit: 10, retrieval: { mode: "hybrid" as const } });
    expect((await store.search(query("oldquartz"))).map((hit) => hit.record.id)).toContain(before.id);
    await store.update(before.id, { content: "newtopaz" });
    expect((await store.search(query("newtopaz"))).map((hit) => hit.record.id)).toContain(before.id);
    expect((await store.search(query("oldquartz"))).map((hit) => hit.record.id)).not.toContain(before.id);
  });

  it.each(["orgId", "ownerId", "scope", "id", "createdAt", "updatedAt", "workspaceId", "agentId", "agentIds", "sessionId", "unknown"])(
    "rejects forbidden own patch key %s without changing the record or log",
    async (key) => {
      const store = await create();
      const before = await store.put(note());
      const patch = { [key]: "changed" } as unknown as MemoryRecordUpdate;
      await expect(store.update(before.id, patch)).rejects.toThrow(TypeError);
      await expect(store.update(before.id, patch)).rejects.toThrow(key);
      expect(await store.get(before.id)).toEqual(before);
      expect((await store.history(before.id)).map((operation) => operation.kind)).toEqual(["record.put"]);
    }
  );

  it("rejects non-enumerable and symbol own patch keys", async () => {
    const store = await create();
    const before = await store.put(note());
    await expect(store.update(before.id, Object.defineProperty({}, "orgId", { value: "org-b" }))).rejects.toThrow("orgId");
    const key = Symbol("unexpected");
    await expect(store.update(before.id, { [key]: true } as MemoryRecordUpdate)).rejects.toThrow("Symbol(unexpected)");
    expect(await store.get(before.id)).toEqual(before);
  });

  it("another tenant gets undefined from get/update and no history or mutation", async () => {
    const store = await create({ tenancy: "multi-tenant" });
    const before = await store.put(note());
    expect(await store.get(before.id, { identity: otherIdentity })).toBeUndefined();
    expect(await store.update(before.id, { content: "forbidden" }, { identity: otherIdentity })).toBeUndefined();
    expect(await store.history(before.id, { identity: otherIdentity })).toEqual([]);
    expect(await store.get(before.id, { identity })).toEqual(before);
    expect((await store.history(before.id, { identity })).map((operation) => operation.kind)).toEqual(["record.put"]);
  });

  it("get supports administrator and own-identity reads and returns undefined for missing ids", async () => {
    const store = await create();
    const before = await store.put(note());
    expect(await store.get(before.id)).toEqual(before);
    expect(await store.get(before.id, { identity })).toEqual(before);
    expect(await store.get(before.id, { identity: { ...identity, ownerId: "other-owner" } })).toBeUndefined();
    expect(await store.get("mem_missing")).toBeUndefined();
  });

  it("multi-tenant get/update/history require the same identity as delete", async () => {
    const store = await create({ tenancy: "multi-tenant" });
    const before = await store.put(note());
    await expect(store.get(before.id)).rejects.toMatchObject({ code: "MEMORY_IDENTITY_REQUIRED" });
    await expect(store.update(before.id, { content: "forbidden" })).rejects.toMatchObject({ code: "MEMORY_IDENTITY_REQUIRED" });
    await expect(store.history(before.id)).rejects.toMatchObject({ code: "MEMORY_IDENTITY_REQUIRED" });
    await expect(store.update(before.id, { content: "forbidden" }, { identity: { ownerId: identity.ownerId } })).rejects.toMatchObject({ code: "MEMORY_SCOPE" });
    expect(await store.update(before.id, { content: "allowed" }, { identity })).toMatchObject({ id: before.id, content: "allowed" });
  });

  it("history lists only this record's put then update with before/after and actor", async () => {
    const store = await create();
    const before = await store.put(note());
    await store.put(note("unrelated"));
    const after = await store.update(before.id, { content: "newtopaz" }, { actor: { userId: "editor", agentId: "editor-agent" } });
    const history = await store.history(before.id);
    expect(history.map((operation) => operation.kind)).toEqual(["record.put", "record.update"]);
    expect(history[0]).toMatchObject({ memoryId: before.id });
    expect(history[0]!.after).toEqual(legacySnapshot(before));
    expect(history[1]).toMatchObject({ memoryId: before.id, before, after, actorUserId: "editor", actorAgentId: "editor-agent" });
    expect(history[0]!.createdAt <= history[1]!.createdAt).toBe(true);
    expect(await store.listOperations({ kind: "record.update" })).toEqual([history[1]]);
    expect(MEMORY_OPERATION_KINDS).toContain("record.update");
  });

  it("deleted history uses the last snapshot's tenant and retains delete after update", async () => {
    const store = await create({ tenancy: "multi-tenant" });
    const before = await store.put(note());
    await store.update(before.id, { content: "newtopaz" }, { identity });
    expect(await store.delete(before.id, { identity })).toBe(true);
    expect(await store.get(before.id, { identity })).toBeUndefined();
    expect((await store.history(before.id, { identity })).map((operation) => operation.kind)).toEqual(["record.put", "record.update", "record.delete"]);
    expect(await store.history(before.id, { identity: otherIdentity })).toEqual([]);
  });

  it.each([false, true])("deleted history authorizes the final logged tenant after a backward clock and rehome (redactContent=%s)", async (redactContent) => {
    const store = await create({ tenancy: "multi-tenant" });
    const before = await rehomeAndDeleteWithBackwardClock(store, redactContent);
    expect(await store.history(before.id, { identity })).toEqual([]);
    const history = await store.history(before.id, { identity: otherIdentity });
    expect(history).toHaveLength(3);
    expect(history.find((operation) => operation.kind === "record.update")!.after).toMatchObject({ orgId: otherIdentity.orgId });
    expect(await store.get(before.id, { identity: otherIdentity })).toBeUndefined();
  });

  it.each([false, true])("redacted deletion immediately after restore/rehome cannot reuse the former tenant snapshot (earlier update=%s)", async (earlierUpdate) => {
    const store = await create({ tenancy: "multi-tenant" });
    const before = await store.put(note());
    if (earlierUpdate) await store.update(before.id, { content: "known former binding" }, { identity });
    const bundle = await store.exportSnapshot();
    await store.restoreSnapshot(createMemorySnapshotBundle({
      ...bundle,
      records: bundle.records.map((record) => ({ ...record, orgId: otherIdentity.orgId }))
    }), { allowOrgRehome: true, actor: { userId: "administrator" } });
    // No update/temporal/consolidation supplies a snapshot of the new binding.
    expect(await store.delete(before.id, { identity: otherIdentity, redactContent: true })).toBe(true);
    expect(await store.history(before.id, { identity })).toEqual([]);
    expect(await store.history(before.id, { identity: otherIdentity })).toEqual([]);
    const deletion = (await store.listOperations({ memoryId: before.id })).at(-1)!;
    expect(deletion.before).toBeUndefined();
    expect(deletion.after).toBeUndefined();
    expect(deletion.metadata?.beforeSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("deleted legacy snapshots without a complete organization binding do not authorize a tenant", async () => {
    const store = await create();
    const before = await store.put(note());
    await store.delete(before.id, { identity });
    // Existing put/delete payloads omit orgId; absence is not evidence that this was an org-less record.
    expect(await store.history(before.id, { identity })).toEqual([]);
    expect(await store.history(before.id, { identity: otherIdentity })).toEqual([]);
    expect((await store.history(before.id)).map((operation) => operation.kind)).toEqual(["record.put", "record.delete"]);
  });

  it("ordinary redacted deletion retains history when the last update snapshot matches the final record", async () => {
    const store = await create({ tenancy: "multi-tenant" });
    const before = await store.put(note());
    await store.update(before.id, { content: "final note" }, { identity });
    await store.delete(before.id, { identity, redactContent: true });
    expect((await store.history(before.id, { identity })).map((operation) => operation.kind)).toEqual([
      "record.put", "record.update", "record.delete"
    ]);
    expect(await store.history(before.id, { identity: otherIdentity })).toEqual([]);
  });

  it("history presents out-of-order timestamps oldest first without reordering the mutation log", async () => {
    const store = await create({ tenancy: "multi-tenant" });
    const before = await rehomeAndDeleteWithBackwardClock(store);
    const history = await store.history(before.id, { identity: otherIdentity });
    expect(history.map((operation) => operation.kind)).toEqual(["record.update", "record.delete", "record.put"]);
    expect(history.map((operation) => operation.createdAt)).toEqual([
      "2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z", "2026-01-03T00:00:00.000Z"
    ]);
    expect((await store.listOperations({ memoryId: before.id })).map((operation) => operation.kind)).toEqual([
      "record.put", "record.update", "record.delete"
    ]);
    expect(await store.history(before.id, { identity })).toEqual([]);
  });

  it("ignores inherited patch fields including Object.prototype fields", async () => {
    const store = await create();
    const before = await store.put(note());
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "importance");
    let after: MemoryRecord | undefined;
    try {
      Object.defineProperty(Object.prototype, "importance", { configurable: true, value: 999, writable: true });
      const patch = Object.assign(Object.create({ orgId: "org-b", content: "inherited" }), { tags: ["changed"] });
      after = await store.update(before.id, patch);
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "importance");
      else Object.defineProperty(Object.prototype, "importance", previous);
    }
    expect(after).toMatchObject({ id: before.id, content: before.content, orgId: identity.orgId, importance: before.importance, tags: ["changed"] });
  });

  it("updating a missing id returns undefined and creates no history", async () => {
    const store = await create();
    expect(await store.update("mem_missing", { content: "newtopaz" })).toBeUndefined();
    expect(await store.history("mem_missing")).toEqual([]);
    expect(await store.list()).toEqual([]);
  });

  it("updates all mutable fields and stores expiresAt in metadata for recall", async () => {
    const store = await create();
    const before = await store.put(note());
    const after = await store.update(before.id, {
      content: "newtopaz", importance: 0.9, tags: ["changed"], kind: "procedural",
      metadata: { source: "replacement" }, expiresAt: "2000-01-01T00:00:00.000Z"
    });
    expect(after).toMatchObject({ id: before.id, content: "newtopaz", importance: 0.9, tags: ["changed"], kind: "procedural", metadata: { source: "replacement", expiresAt: "2000-01-01T00:00:00.000Z" } });
    expect(Object.hasOwn(after!, "expiresAt")).toBe(false);
    expect(await store.search({ text: "newtopaz", ...identity, scopes: ["user"] })).toEqual([]);
  });

  it("invalidates both vector caches and immediately replaces warmed lexical postings", async () => {
    const store = await create({ lexical: true });
    const before = await store.put(note());
    const query = { text: "oldquartz", ...identity, scopes: ["user" as const], retrieval: { mode: "hybrid" as const } };
    await store.search(query);
    const caches = store as unknown as {
      embeddingIndex: Map<string, number[]>;
      gistEmbeddingIndex: Map<string, number[]>;
      lexicalRecall: MemoryLexicalRecall;
    };
    const ids = new Set([before.id]);
    expect(caches.lexicalRecall.index.score("oldquartz", ids)).toHaveLength(1);
    caches.embeddingIndex.set(before.id, [1, 0]);
    caches.gistEmbeddingIndex.set(before.id, [0, 1]);
    await store.update(before.id, { content: "newtopaz" });
    expect(caches.embeddingIndex.has(before.id)).toBe(false);
    expect(caches.gistEmbeddingIndex.has(before.id)).toBe(false);
    expect(caches.lexicalRecall.index.score("oldquartz", ids)).toHaveLength(0);
    expect(caches.lexicalRecall.index.score("newtopaz", ids)).toHaveLength(1);
  });

  it("an update fences an in-flight search before it can publish stale vectors", async () => {
    let release!: () => void;
    let started!: () => void;
    const paused = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const store = await create({ lexical: null, embedder: { embed: async () => { started(); await paused; return [1, 0]; } } });
    const before = await store.put(note());
    const pending = store.search({ text: "oldquartz", ...identity, scopes: ["user"] });
    await entered;
    try {
      await store.update(before.id, { content: "newtopaz" });
    } finally { release(); }
    expect(await pending).toEqual([]);
    const cache = (store as unknown as { embeddingIndex: Map<string, number[]> }).embeddingIndex;
    expect(cache.has(before.id)).toBe(false);
  });

  it("history includes temporal and consolidation writes in lifecycle order", async () => {
    const store = await create({ tenancy: "multi-tenant" });
    const before = await store.put(note());
    const temporal = await store.applyTemporalEnvelope(before.id, createBitemporalEnvelope({
      validFrom: "2026-01-01T00:00:00.000Z", recordedAt: "2026-01-02T00:00:00.000Z"
    }));
    const after = await store.update(before.id, { content: "newtopaz" }, { identity });
    const consolidated = await store.applyConsolidationWrite({ ...after!, tags: ["consolidated"] });
    await store.delete(before.id, { identity, redactContent: true });
    const history = await store.history(before.id, { identity });
    expect(history.map((operation) => operation.kind)).toEqual([
      "record.put", "record.temporal", "record.update", "record.consolidate", "record.delete"
    ]);
    expect(history[1]!.before).toEqual(legacySnapshot(before));
    expect(history[1]!.after).toEqual(legacySnapshot(temporal!));
    expect(history[3]!.before).toEqual(legacySnapshot(after!));
    expect(history[3]!.after).toEqual(legacySnapshot(consolidated));
    expect(history[4]!.before).toBeUndefined();
    expect(await store.history(before.id, { identity: otherIdentity })).toEqual([]);
  });

  it("expiry-only patches preserve metadata and invalid expiry changes nothing", async () => {
    const store = await create();
    const before = await store.put(note());
    await expect(store.update(before.id, { expiresAt: "not-a-timestamp" })).rejects.toThrow("expiresAt");
    expect(await store.get(before.id)).toEqual(before);
    const after = await store.update(before.id, { expiresAt: "2999-01-01T00:00:00.000Z" });
    expect(after!.metadata).toEqual({ source: "original", expiresAt: "2999-01-01T00:00:00.000Z" });
  });

  it("the default update write gate blocks valid content without changing the record or history", async () => {
    const store = await create();
    const before = await store.put(note());
    const after = await store.update(before.id, { content: "valid clean update" });
    expect(after).toMatchObject({ id: before.id, content: "valid clean update" });
    const history = await store.history(before.id);
    const error = await store.update(before.id, { content: `deploy token is ${blockedToken}` }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MemoryWriteBlockedError);
    expect(error).toMatchObject({ code: "MEMORY_WRITE_BLOCKED", blockedBy: ["secret.github-token"] });
    expect(await store.get(before.id)).toEqual(after);
    expect(await store.history(before.id)).toEqual(history);
    expect(JSON.stringify(await store.listOperations())).not.toContain(blockedToken);
  });

  it("configured update write-gate masking matches put in the returned record and audit snapshot", async () => {
    const store = await create({ writeGate: { blockOn: { secrets: false } } });
    const content = `deploy token is ${blockedToken}`;
    const put = await store.put(note(content));
    const before = await store.put(note());
    const after = await store.update(before.id, { content });
    expect(after!.content).toEqual(put.content);
    expect(after!.content).not.toContain(blockedToken);
    expect(after!.content).toContain("[REDACTED:");
    expect(after!.metadata?.memoryGuard).toBeDefined();
    expect(await store.get(before.id)).toEqual(after);
    const history = await store.history(before.id);
    expect(history.map((operation) => operation.kind)).toEqual(["record.put", "record.update"]);
    expect(history[1]!.after).toEqual(after);
    expect(JSON.stringify(history)).not.toContain(blockedToken);
  });

  it("rejects an invalid resulting record just as put does, without a partial write", async () => {
    const store = await create();
    const before = await store.put(note());
    for (const patch of [{ importance: Number.NaN }, { content: 42 }, { tags: null }]) {
      await expect(store.update(before.id, patch as unknown as MemoryRecordUpdate)).rejects.toThrow();
    }
    expect(await store.get(before.id)).toEqual(before);
    expect((await store.history(before.id)).map((operation) => operation.kind)).toEqual(["record.put"]);
  });
});

describe("in-memory restore history publication", () => {
  it("concurrent redacted deletion during restore cannot authorize the former organization", async () => {
    const store = new InMemoryMemoryStore({ ...options, tenancy: "multi-tenant" });
    const before = await store.put(note());
    await store.update(before.id, { content: "known former binding" }, { identity });
    const bundle = await store.exportSnapshot();
    const rehomed = createMemorySnapshotBundle({
      ...bundle,
      records: bundle.records.map((record) => ({ ...record, orgId: otherIdentity.orgId }))
    });
    let restoreSettled = false;
    let inspect!: () => void;
    const inspecting = new Promise<void>((resolve) => { inspect = resolve; });
    const observation = inspecting.then(async () => {
      const settled = restoreSettled;
      // Capture all three calls synchronously, before any restore continuation can run.
      const current = store.get(before.id, { identity: otherIdentity });
      const deleted = store.delete(before.id, { identity: otherIdentity, redactContent: true });
      const history = store.history(before.id, { identity });
      return { settled, current: await current, deleted: await deleted, history: await history };
    });
    const listBlocks = store.listBlocks.bind(store);
    const listing = vi.spyOn(store, "listBlocks").mockImplementationOnce(() => {
      const blocks = listBlocks();
      // The observer queues immediately after restore's last pre-publication await.
      // It runs before the caller receives restore's result, without sleeps or polling.
      void blocks.then(inspect);
      return blocks;
    });
    const restoring = store.restoreSnapshot(rehomed, { allowOrgRehome: true, actor: { userId: "administrator" } })
      .then((snapshot) => { restoreSettled = true; return snapshot; });
    try {
      const [observed] = await Promise.all([observation, restoring]);
      expect(observed.settled).toBe(false);
      expect(observed.current).toMatchObject({ id: before.id, orgId: otherIdentity.orgId });
      expect(observed.deleted).toBe(true);
      expect(observed.history).toEqual([]);
      expect(await store.history(before.id, { identity })).toEqual([]);
      expect(await store.history(before.id, { identity: otherIdentity })).toEqual([]);
      const operations = await store.listOperations();
      expect(operations.slice(-2).map((operation) => operation.kind)).toEqual(["snapshot.restore", "record.delete"]);
      const deletion = operations.at(-1)!;
      expect(deletion.before).toBeUndefined();
      expect(deletion.after).toBeUndefined();
      expect(deletion.metadata?.beforeSha256).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      listing.mockRestore();
    }
  });
});

describe("file record update durability", () => {
  it.each(["get", "update", "history"] as const)("cold %s ignores an Object.prototype-only aborted signal", async (entryPoint) => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-record-cold-signal-"));
    dirs.push(dir);
    const file = path.join(dir, "memory.json");
    const writer = new FileMemoryStore(file, { ...options, encryption: false });
    const before = await writer.put(note());
    const initialHistory = await writer.history(before.id);
    // Every entry point gets its own new instance; no earlier call can warm its document cache.
    const cold = new FileMemoryStore(file, { ...options, encryption: false });
    const controller = new AbortController();
    controller.abort();
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "signal");
    let firstRead: MemoryRecord | undefined;
    let firstHistory: Awaited<ReturnType<FileMemoryStore["history"]>> | undefined;
    let after: MemoryRecord | undefined;
    let readBack: MemoryRecord | undefined;
    let history: Awaited<ReturnType<FileMemoryStore["history"]>> | undefined;
    try {
      Object.defineProperty(Object.prototype, "signal", { configurable: true, value: controller.signal, writable: true });
      if (entryPoint === "get") firstRead = await cold.get(before.id);
      if (entryPoint === "history") firstHistory = await cold.history(before.id);
      after = await cold.update(before.id, { content: "cold reader update" });
      readBack = await cold.get(before.id);
      history = await cold.history(before.id);
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "signal");
      else Object.defineProperty(Object.prototype, "signal", previous);
    }
    if (entryPoint === "get") expect(firstRead).toEqual(before);
    if (entryPoint === "history") expect(firstHistory).toEqual(initialHistory);
    expect(after).toMatchObject({ id: before.id, content: "cold reader update" });
    expect(readBack).toEqual(after);
    expect(history!.map((operation) => operation.kind)).toEqual(["record.put", "record.update"]);
    expect(history![1]).toMatchObject({ before, after });
    const fresh = new FileMemoryStore(file, { ...options, encryption: false });
    expect(await fresh.get(before.id)).toEqual(after);
    expect(await fresh.history(before.id)).toEqual(history);
  });

  it("locked document refresh after a peer write ignores an Object.prototype-only aborted signal", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-record-refresh-signal-"));
    dirs.push(dir);
    const file = path.join(dir, "memory.json");
    const writer = new FileMemoryStore(file, { ...options, encryption: false });
    const peer = new FileMemoryStore(file, { ...options, encryption: false });
    const before = await writer.put(note());
    const controller = new AbortController();
    controller.abort();
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "signal");
    const seam = writer as unknown as { flush: (...args: unknown[]) => Promise<void> };
    const flush = seam.flush.bind(writer);
    let peerRecord: MemoryRecord | undefined;
    seam.flush = async (...args) => {
      seam.flush = flush;
      // Publish after the writer's load, forcing the authoritative read inside its lock.
      peerRecord = await peer.update(before.id, { tags: ["peer published before refresh"] });
      Object.defineProperty(Object.prototype, "signal", { configurable: true, value: controller.signal, writable: true });
      return flush(...args);
    };
    let after: MemoryRecord | undefined;
    try {
      after = await writer.update(before.id, { content: "refreshed update" });
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "signal");
      else Object.defineProperty(Object.prototype, "signal", previous);
      seam.flush = flush;
    }
    expect(peerRecord).toMatchObject({ id: before.id, tags: ["peer published before refresh"] });
    expect(after).toMatchObject({ id: before.id, content: "refreshed update", tags: peerRecord!.tags });
    const fresh = new FileMemoryStore(file, { ...options, encryption: false });
    expect(await fresh.get(before.id)).toEqual(after);
    const history = await fresh.history(before.id);
    expect(history.map((operation) => operation.kind)).toEqual(["record.put", "record.update", "record.update"]);
    expect(history[1]).toMatchObject({ before, after: peerRecord });
    expect(history[2]).toMatchObject({ before: peerRecord, after });
  });

  it.each(["inherited", "caller"] as const)("contended dispatch retry distinguishes %s signal authority", async (authority) => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-record-dispatch-wait-"));
    dirs.push(dir);
    const file = path.join(dir, "memory.json");
    const store = new FileMemoryStore(file, { ...options, encryption: false });
    const before = await store.put(note());
    const lock = `${file}.selection-dispatch.lock`;
    // Unknown ownership is deliberately not reaped: this is a real competing lease.
    await symlink("competing-dispatch-owner", lock);
    const controller = new AbortController();
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "signal");
    const { setTimeout: realWait } = await vi.importActual<typeof import("node:timers/promises")>("node:timers/promises");
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => { entered = resolve; });
    const timer = vi.mocked(dispatchTimers.setTimeout).mockClear().mockImplementation((delay, value, captured) => {
      entered();
      return realWait(delay, value, captured);
    });
    let pending: Promise<MemoryRecord | undefined> | undefined;
    let outcome: Promise<unknown> | undefined;
    try {
      if (authority === "inherited") {
        controller.abort();
        Object.defineProperty(Object.prototype, "signal", { configurable: true, value: controller.signal, writable: true });
      }
      pending = store.update(before.id, { content: "waited note" }, authority === "caller" ? { signal: controller.signal } : undefined);
      outcome = pending.catch((error: unknown) => error); // observe rejections while the lease is held
      await Promise.race([
        waiting,
        realWait(2_000, undefined, Object.create(null)).then(() => { throw new Error("dispatch retry was not entered"); })
      ]);
      expect(timer).toHaveBeenCalled();
      if (authority === "caller") controller.abort();
      await unlink(lock);
      if (authority === "caller") {
        await expect(pending).rejects.toMatchObject({ code: "MEMORY_LOCK_WAIT_ABORTED" });
      } else {
        expect(await pending).toMatchObject({ id: before.id, content: "waited note" });
      }
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "signal");
      else Object.defineProperty(Object.prototype, "signal", previous);
      await rm(lock, { force: true });
      await outcome;
      timer.mockReset().mockImplementation(realWait);
    }
    const fresh = new FileMemoryStore(file, { ...options, encryption: false });
    if (authority === "caller") {
      expect(await fresh.get(before.id)).toEqual(before);
      expect((await fresh.history(before.id)).map((operation) => operation.kind)).toEqual(["record.put"]);
    } else {
      const after = await fresh.get(before.id);
      expect(after).toEqual(await pending);
      expect((await fresh.history(before.id))[1]).toMatchObject({ before, after });
    }
  });

  it.each(["signal", "lockTimeoutMs", "redactContent"] as const)("ignores Object.prototype-only %s through the file update dispatch envelope", async (key) => {
    const store = await factories[1]!.create();
    const before = await store.put(note());
    const controller = new AbortController();
    controller.abort();
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, key);
    const restore = () => {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, key);
      else Object.defineProperty(Object.prototype, key, previous);
    };
    const seam = store as unknown as {
      flushWithinDispatchTurn: (apply: () => void, options: object) => Promise<unknown>;
    };
    const flush = seam.flushWithinDispatchTurn.bind(store);
    let entered = false;
    seam.flushWithinDispatchTurn = async (apply, captured) => {
      entered = true;
      // Keep the pollution active through real file I/O, not just the dispatch boundary.
      expect(Object.isFrozen(captured)).toBe(true);
      expect(Object.getPrototypeOf(captured)).toBeNull();
      expect(Object.hasOwn(captured, "signal")).toBe(false);
      expect(Object.hasOwn(captured, "redactContent")).toBe(false);
      expect(Object.hasOwn(captured, "lockTimeoutMs")).toBe(true); // own remaining dispatch budget
      return flush(apply, captured);
    };
    let after: MemoryRecord | undefined;
    try {
      Object.defineProperty(Object.prototype, key, key === "signal"
        ? { configurable: true, value: controller.signal, writable: true }
        : { configurable: true, get() { throw new Error(`inherited ${key} was read`); } });
      after = await store.update(before.id, { content: "newtopaz" });
    } finally {
      restore();
      seam.flushWithinDispatchTurn = flush;
    }
    expect(entered).toBe(true);
    expect(after).toMatchObject({ id: before.id, content: "newtopaz" });
    expect(await store.get(before.id)).toEqual(after);
    expect((await store.history(before.id))[1]).toMatchObject({ before, after });
  });

  it("inherited document-control flags cannot skip the locked refresh during update", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-record-update-flags-"));
    dirs.push(dir);
    const file = path.join(dir, "memory.json");
    const writer = new FileMemoryStore(file, { ...options, encryption: false });
    const peer = new FileMemoryStore(file, { ...options, encryption: false });
    const before = await writer.put(note());
    const previousReplace = Object.getOwnPropertyDescriptor(Object.prototype, "replaceDocument");
    const previousRead = Object.getOwnPropertyDescriptor(Object.prototype, "readFirst");
    const seam = writer as unknown as { flush: (...args: unknown[]) => Promise<void> };
    const flush = seam.flush.bind(writer);
    seam.flush = async (...args) => {
      seam.flush = flush;
      await peer.update(before.id, { tags: ["peer"] });
      Object.defineProperty(Object.prototype, "replaceDocument", { configurable: true, value: true, writable: true });
      Object.defineProperty(Object.prototype, "readFirst", { configurable: true, value: false, writable: true });
      return flush(...args);
    };
    let after: MemoryRecord | undefined;
    try {
      after = await writer.update(before.id, { content: "newtopaz" });
    } finally {
      if (previousReplace === undefined) Reflect.deleteProperty(Object.prototype, "replaceDocument");
      else Object.defineProperty(Object.prototype, "replaceDocument", previousReplace);
      if (previousRead === undefined) Reflect.deleteProperty(Object.prototype, "readFirst");
      else Object.defineProperty(Object.prototype, "readFirst", previousRead);
      seam.flush = flush;
    }
    expect(after).toMatchObject({ id: before.id, tags: ["peer"], content: "newtopaz" });
    const fresh = new FileMemoryStore(file, { ...options, encryption: false });
    expect(await fresh.get(before.id)).toEqual(after);
    expect((await fresh.history(before.id)).map((operation) => operation.kind)).toEqual(["record.put", "record.update", "record.update"]);
  });

  it.each([false, true])("reload authorizes only the final logged tenant after a backward clock and rehome (redactContent=%s)", async (redactContent) => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-record-history-clock-"));
    dirs.push(dir);
    const file = path.join(dir, "memory.json");
    const store = new FileMemoryStore(file, { ...options, encryption: false, tenancy: "multi-tenant" });
    const before = await rehomeAndDeleteWithBackwardClock(store, redactContent);
    const fresh = new FileMemoryStore(file, { ...options, encryption: false, tenancy: "multi-tenant" });
    expect(await fresh.history(before.id, { identity })).toEqual([]);
    expect((await fresh.history(before.id, { identity: otherIdentity })).map((operation) => operation.kind)).toEqual([
      "record.update", "record.delete", "record.put"
    ]);
    expect((await fresh.listOperations({ memoryId: before.id })).map((operation) => operation.kind)).toEqual([
      "record.put", "record.update", "record.delete"
    ]);
  });

  it.each(["owner", "organization"] as const)("legacy timestamp-sorted deleted history fails closed for %s binding across unrelated writes and reloads", async (binding) => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-record-legacy-history-"));
    dirs.push(dir);
    const file = path.join(dir, "memory.json");
    const former = binding === "owner" ? { ownerId: "former-owner" } : identity;
    const final = binding === "owner" ? { ownerId: "final-owner" } : otherIdentity;
    const base = { id: "mem_legacy", scope: "user", kind: "semantic", content: "legacy note", tags: [], importance: 0.5,
      createdAt: "2026-01-03T00:00:00.000Z", updatedAt: "2026-01-03T00:00:00.000Z" };
    const first = { ...base, ...former };
    const last = { ...base, ...final, updatedAt: "2026-01-01T00:00:00.000Z" };
    // A pre-FIX2 v2 document persisted in timestamp order, not mutation order; no provenance marker.
    await writeFile(file, JSON.stringify({ version: 2, records: [], blocks: [], links: [], operations: [
      { id: "op_temporal", kind: "record.temporal", memoryId: base.id, createdAt: "2026-01-01T00:00:00.000Z", before: last, after: last },
      { id: "op_delete", kind: "record.delete", memoryId: base.id, createdAt: "2026-01-02T00:00:00.000Z", before: last },
      { id: "op_put", kind: "record.put", memoryId: base.id, createdAt: "2026-01-03T00:00:00.000Z", after: first }
    ] }));
    const storeOptions = { ...options, tenancy: binding === "owner" ? "single-org" as const : "multi-tenant" as const };
    const store = new FileMemoryStore(file, { ...storeOptions, encryption: false });
    expect(await store.history(base.id, { identity: former })).toEqual([]);
    expect(await store.history(base.id, { identity: final })).toEqual([]);
    await store.put(note("unrelated new write"));
    const fresh = new FileMemoryStore(file, { ...storeOptions, encryption: false });
    expect(await fresh.history(base.id, { identity: former })).toEqual([]);
    expect(await fresh.history(base.id, { identity: final })).toEqual([]);
    const document = JSON.parse(await readFile(file, "utf8")) as { operationsInMutationOrder?: boolean };
    expect(document.operationsInMutationOrder).not.toBe(true);
  });

  it("reload fails closed after an immediate redacted rehome deletion without a new record snapshot", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-record-rehome-redacted-"));
    dirs.push(dir);
    const file = path.join(dir, "memory.json");
    const storeOptions = { ...options, tenancy: "multi-tenant" as const };
    const store = new FileMemoryStore(file, { ...storeOptions, encryption: false });
    const before = await store.put(note());
    await store.update(before.id, { content: "known former binding" }, { identity });
    const bundle = await store.exportSnapshot();
    await store.restoreSnapshot(createMemorySnapshotBundle({
      ...bundle, records: bundle.records.map((record) => ({ ...record, orgId: otherIdentity.orgId }))
    }), { allowOrgRehome: true, actor: { userId: "administrator" } });
    await store.delete(before.id, { identity: otherIdentity, redactContent: true });
    const fresh = new FileMemoryStore(file, { ...storeOptions, encryption: false });
    expect(await fresh.history(before.id, { identity })).toEqual([]);
    expect(await fresh.history(before.id, { identity: otherIdentity })).toEqual([]);
  });

  it("reload keeps the record and history unchanged after an update write-gate refusal", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-record-update-gate-"));
    dirs.push(dir);
    const file = path.join(dir, "memory.json");
    const store = new FileMemoryStore(file, { ...options, encryption: false });
    const before = await store.put(note());
    const history = await store.history(before.id);
    await expect(store.update(before.id, { content: `deploy token is ${blockedToken}` }))
      .rejects.toMatchObject({ code: "MEMORY_WRITE_BLOCKED", blockedBy: ["secret.github-token"] });
    const fresh = new FileMemoryStore(file, { ...options, encryption: false });
    expect(await fresh.get(before.id)).toEqual(before);
    expect(await fresh.history(before.id)).toEqual(history);
    expect(JSON.stringify(await fresh.listOperations())).not.toContain(blockedToken);
  });

  it("reload preserves configured update masking in the record and audit snapshot", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-record-update-masking-"));
    dirs.push(dir);
    const file = path.join(dir, "memory.json");
    const store = new FileMemoryStore(file, { ...options, encryption: false, writeGate: { blockOn: { secrets: false } } });
    const before = await store.put(note());
    const after = await store.update(before.id, { content: `deploy token is ${blockedToken}` });
    expect(after!.content).not.toContain(blockedToken);
    expect(after!.content).toContain("[REDACTED:");
    const fresh = new FileMemoryStore(file, { ...options, encryption: false });
    expect(await fresh.get(before.id)).toEqual(after);
    expect((await fresh.history(before.id))[1]!.after).toEqual(after);
    expect(JSON.stringify(await fresh.listOperations())).not.toContain(blockedToken);
  });

  it("reload preserves the updated record, record.update kind and deleted tenant history", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-record-update-reload-"));
    dirs.push(dir);
    const file = path.join(dir, "memory.json");
    const store = new FileMemoryStore(file, { ...options, encryption: false, tenancy: "multi-tenant" });
    const before = await store.put(note());
    const after = await store.update(before.id, { content: "newtopaz" }, { identity });
    const fresh = new FileMemoryStore(file, { ...options, encryption: false, tenancy: "multi-tenant" });
    expect(await fresh.get(before.id, { identity })).toEqual(after);
    expect((await fresh.history(before.id, { identity })).map((operation) => operation.kind)).toEqual(["record.put", "record.update"]);
    await fresh.delete(before.id, { identity });
    const deleted = new FileMemoryStore(file, { ...options, encryption: false, tenancy: "multi-tenant" });
    expect((await deleted.history(before.id, { identity })).map((operation) => operation.kind)).toEqual(["record.put", "record.update", "record.delete"]);
    expect(await deleted.history(before.id, { identity: otherIdentity })).toEqual([]);
  });

  it("rebuilds from the latest record under the file lock without losing another patch", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-record-update-merge-"));
    dirs.push(dir);
    const file = path.join(dir, "memory.json");
    const writer = new FileMemoryStore(file, { ...options, encryption: false });
    const peer = new FileMemoryStore(file, { ...options, encryption: false });
    const before = await writer.put(note());
    const seam = writer as unknown as { flush: (...args: unknown[]) => Promise<void> };
    const flush = seam.flush.bind(writer);
    seam.flush = async (...args) => {
      seam.flush = flush;
      await peer.update(before.id, { tags: ["peer"] });
      return flush(...args);
    };
    const after = await writer.update(before.id, { content: "newtopaz" });
    expect(after).toMatchObject({ id: before.id, tags: ["peer"], content: "newtopaz" });
    const history = await writer.history(before.id);
    expect(history.map((operation) => operation.kind)).toEqual(["record.put", "record.update", "record.update"]);
    expect(history[2]!.before).toMatchObject({ tags: ["peer"], content: "oldquartz" });
    expect(await new FileMemoryStore(file, { ...options, encryption: false }).get(before.id)).toEqual(after);
  });

  it("does not resurrect a record deleted before the file lock is taken", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-record-update-delete-"));
    dirs.push(dir);
    const file = path.join(dir, "memory.json");
    const writer = new FileMemoryStore(file, { ...options, encryption: false });
    const peer = new FileMemoryStore(file, { ...options, encryption: false });
    const before = await writer.put(note());
    const seam = writer as unknown as { flush: (...args: unknown[]) => Promise<void> };
    const flush = seam.flush.bind(writer);
    seam.flush = async (...args) => {
      seam.flush = flush;
      expect(await peer.delete(before.id)).toBe(true);
      return flush(...args);
    };
    expect(await writer.update(before.id, { content: "never-published" })).toBeUndefined();
    expect(await new FileMemoryStore(file, { ...options, encryption: false }).get(before.id)).toBeUndefined();
    expect((await writer.history(before.id)).map((operation) => operation.kind)).toEqual(["record.put", "record.delete"]);
  });

  it("an aborted file update leaves the record and history unchanged", async () => {
    const store = await factories[1]!.create();
    const before = await store.put(note());
    const controller = new AbortController();
    controller.abort();
    await expect(store.update(before.id, { content: "never-published" }, { signal: controller.signal, lockTimeoutMs: 100 })).rejects.toThrow();
    expect(await store.get(before.id)).toEqual(before);
    expect((await store.history(before.id)).map((operation) => operation.kind)).toEqual(["record.put"]);
  });
});

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { FileMemoryStore, type MemoryStore } from "./stores/memory.js";
import { recordOperationalLesson, operationalLessonFingerprint } from "./memory-operational-lessons.js";
import { operationalLessonClassification, sweepLegacyOperationalLessons } from "./memory-operational-lesson-sweep.js";
import type { MemoryRecord } from "./types.js";

const fileStore = (file: string, options: ConstructorParameters<typeof FileMemoryStore>[1] = {}): FileMemoryStore => new FileMemoryStore(file, { ...options, encryption: false });

const dirs: string[] = [];
// One tenancy (agent-a in workspace ws) for every record: a lesson is merged only within its own tenancy.
const input = { content: "AVOID: synthetic missing fixture.", tags: ["failure"], importance: 0.9, agentId: "agent-a", workspaceId: "ws" };
const provenance = { protocol: "omega-embodied-failure-memory/v0", polarity: "failure", ok: false,
  toolName: "file_read", toolCallId: "synthetic-1" };
async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-authority-")); dirs.push(dir);
  const file = path.join(dir, "memory.json"); return { file, store: fileStore(file) };
}
function nativeMetadata(occurrences = 30) {
  return { operationalLessonProtocol: "omega-operational-lesson/v0",
    operationalLessonFingerprint: operationalLessonFingerprint(input.content),
    operationalLessonOccurrences: occurrences, expiresAt: "2099-01-01T00:00:00Z" };
}
async function legacy(store: MemoryStore) {
  return await store.put({ scope: "workspace", workspaceId: input.workspaceId, agentId: input.agentId,
    content: input.content, tags: ["failure"], importance: 0.9, metadata: provenance });
}
function witness(source: MemoryRecord) {
  return { migratedRecordId: source.id, migratedFromScope: source.scope,
    migratedFromImportance: source.importance, migratedAt: "2026-09-10T00:00:00Z" };
}
function refusingRetirement(store: MemoryStore, source: MemoryRecord): MemoryStore {
  return { list: store.list.bind(store), search: store.search.bind(store), put: store.put.bind(store),
    delete: async id => {
      if (id === source.id) throw new Error("synthetic retirement refused");
      return await store.delete(id);
    } };
}
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

it.each(["content", "contradiction", "expiry", "importance"])("normal refresh leaves classifier-ambiguous %s record unchanged", async kind => {
  const { file, store } = await fixture();
  const original = await store.put({ scope: "agent", agentId: input.agentId, workspaceId: input.workspaceId,
    content: kind === "content" ? "Different authored meaning." : input.content,
    tags: ["operational-lesson"], importance: kind === "importance" ? 0.9 : 0.45,
    metadata: { ...nativeMetadata(), ...(kind === "expiry" ? { expiresAt: "invalid" } : {}),
      ...(kind === "contradiction" ? { ...provenance, ok: true } : {}) } });
  expect(operationalLessonClassification(original)).toBe("ambiguous");
  const observed = await recordOperationalLesson(store, input);
  const records = await fileStore(file).list();
  expect(records.find(r => r.id === original.id)).toEqual(original);
  expect(observed.occurrences).toBe(1);
});

it("normal refresh preserves a matching explicit human record", async () => {
  const { file, store } = await fixture();
  const original = await store.put({ scope: "agent", agentId: input.agentId, workspaceId: input.workspaceId, content: input.content,
    tags: ["user-fact"], importance: 0.9, metadata: nativeMetadata() });
  await recordOperationalLesson(store, input);
  expect((await fileStore(file).list()).find(r => r.id === original.id)).toEqual(original);
});

it("a sequential native event retains the pending migration count and its own importance after replay", async () => {
  const { file, store } = await fixture();
  await recordOperationalLesson(store, input);
  const source = await legacy(store);
  expect((await sweepLegacyOperationalLessons(refusingRetirement(store, source), { fallbackAgentId: "unused" })).failures).toHaveLength(1);
  const event = await recordOperationalLesson(fileStore(file), { ...input, importance: 0.55 });
  expect(event.occurrences).toBe(3);
  expect(event.record.metadata?.migratedRecordId).toBe(source.id);
  expect((await sweepLegacyOperationalLessons(fileStore(file), { fallbackAgentId: "unused" })).failures).toEqual([]);
  const final = await fileStore(file).list();
  expect(final).toHaveLength(1);
  expect(final[0]?.metadata?.operationalLessonOccurrences).toBe(3);
  expect(final[0]?.importance).toBe(0.275);
  const subsequent = await recordOperationalLesson(fileStore(file), input);
  expect(subsequent.occurrences).toBe(4);
  expect(subsequent.record.metadata?.migratedRecordId).toBeUndefined();
});

it("replay keeps an older source witness until its retirement even with a newer durable count", async () => {
  const { file, store } = await fixture();
  const source = await legacy(store);
  await store.put({ scope: "agent", agentId: input.agentId, workspaceId: input.workspaceId, content: input.content, tags: [], importance: 0.45,
    metadata: { ...nativeMetadata(2), ...witness(source) } });
  const latest = await store.put({ scope: "agent", agentId: input.agentId, workspaceId: input.workspaceId, content: input.content, tags: [],
    importance: 0.275, metadata: nativeMetadata(3) });
  const before = await readFile(file, "utf8");
  expect((await sweepLegacyOperationalLessons(refusingRetirement(store, source), { fallbackAgentId: "unused" })).failures).toHaveLength(1);
  expect(await readFile(file, "utf8")).toBe(before);
  expect((await sweepLegacyOperationalLessons(fileStore(file), { fallbackAgentId: "unused" })).failures).toEqual([]);
  expect(await fileStore(file).list()).toEqual([latest]);
});

it.each(["multiple", "human-source", "wrong-agent", "wrong-fingerprint"])("refuses %s pending witness before any refresh or sweep writes", async kind => {
  const { file, store } = await fixture();
  const sources = [await legacy(store)];
  if (kind === "multiple") sources.push(await legacy(store));
  for (const source of sources) {
    await store.put({ scope: "agent", agentId: input.agentId, workspaceId: input.workspaceId, content: input.content, tags: [], importance: 0.45,
      metadata: { ...nativeMetadata(2), ...witness(source) } });
  }
  if (kind !== "multiple") {
    // A source edited after the witness was published cannot silently acquire cleanup authority.
    const document = JSON.parse(await readFile(file, "utf8"));
    const source = document.records.find((record: MemoryRecord) => record.id === sources[0]!.id);
    if (kind === "human-source") source.tags = ["user-fact"];
    if (kind === "wrong-agent") source.agentId = "other-agent";
    if (kind === "wrong-fingerprint") source.content = "Changed meaning.";
    const { writeFile } = await import("node:fs/promises");
    await writeFile(file, JSON.stringify(document));
  }
  const before = await readFile(file, "utf8");
  await expect(recordOperationalLesson(fileStore(file), input)).rejects.toThrow(/migration source/);
  expect(await readFile(file, "utf8")).toBe(before);
  if (kind === "multiple") {
    expect((await sweepLegacyOperationalLessons(fileStore(file), { fallbackAgentId: "unused" })).failures).toHaveLength(2);
    expect(await readFile(file, "utf8")).toBe(before);
  }
});

it("does not publish an invalid count when another observation exceeds safe integer precision", async () => {
  const { file, store } = await fixture();
  await store.put({ scope: "agent", agentId: input.agentId, workspaceId: input.workspaceId, content: input.content, tags: [], importance: 0.45,
    metadata: nativeMetadata(Number.MAX_SAFE_INTEGER) });
  const before = await readFile(file, "utf8");
  await expect(recordOperationalLesson(store, input)).rejects.toThrow("safe integer");
  expect(await readFile(file, "utf8")).toBe(before);
});

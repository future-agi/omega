import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { recordOperationalLesson } from "./memory-operational-lessons.js";
import { FileMemoryStore, type MemoryStore } from "./stores/memory.js";
import { sweepLegacyOperationalLessons } from "./memory-operational-lesson-sweep.js";
import type { MemoryRecord } from "./types.js";

const directories: string[] = [];
// One tenancy (agent-a in workspace ws) for every record: a lesson is merged only within its own tenancy.
const input = { content: "AVOID: command `file_read` FAILED with ENOENT.", tags: ["failure"], importance: 0.9, agentId: "agent-a", workspaceId: "ws" };
async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-refresh-durability-")); directories.push(dir);
  const file = path.join(dir, "memory.json"), store = new FileMemoryStore(file);
  const first = await recordOperationalLesson(store, input);
  return { file, store, first };
}
afterEach(async () => { for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true }); });

it("retains the actual persisted lesson when its replacement write is rejected", async () => {
  const { file, store, first } = await fixture();
  const rejecting: MemoryStore = {
    list: store.list.bind(store), search: store.search.bind(store), delete: store.delete.bind(store),
    put: async () => { throw new Error("replacement write refused"); }
  };
  await expect(recordOperationalLesson(rejecting, input)).rejects.toThrow("replacement write refused");
  expect(await new FileMemoryStore(file).list()).toEqual([first.record]);
});

it("resuming an acknowledged native migration does not count its same legacy record twice", async () => {
  const { file, store } = await fixture();
  const legacy = await store.put({ scope: "workspace", workspaceId: input.workspaceId, agentId: input.agentId,
    content: input.content, tags: ["failure"], importance: 0.9,
    metadata: { protocol: "omega-embodied-failure-memory/v0", polarity: "failure", ok: false, toolName: "file_read", toolCallId: "legacy-1" } });
  const interrupted: MemoryStore = {
    list: store.list.bind(store), search: store.search.bind(store), put: store.put.bind(store),
    delete: async id => { if (id === legacy.id) throw new Error("interrupted before legacy retirement"); return await store.delete(id); }
  };
  expect((await sweepLegacyOperationalLessons(interrupted, { fallbackAgentId: "unused" })).failures).toHaveLength(1);
  expect(await new FileMemoryStore(file).list()).toHaveLength(2);
  expect((await sweepLegacyOperationalLessons(new FileMemoryStore(file), { fallbackAgentId: "unused" })).failures).toEqual([]);
  const records = await new FileMemoryStore(file).list();
  expect(records).toHaveLength(1);
  expect(records[0]?.metadata?.operationalLessonOccurrences).toBe(2);
});

it("a failed source retirement retains its witness while later same-identity candidates await retry", async () => {
  const { file, store } = await fixture();
  const rows: MemoryRecord[] = [];
  for (let i = 0; i < 2; i++) rows.push(await store.put({ scope: "workspace", workspaceId: input.workspaceId, agentId: input.agentId,
    content: input.content, tags: ["failure"], importance: 0.9,
    metadata: { protocol: "omega-embodied-failure-memory/v0", polarity: "failure", ok: false, toolName: "file_read", toolCallId: `legacy-${i}` } }));
  const interrupted: MemoryStore = {
    list: store.list.bind(store), search: store.search.bind(store), put: store.put.bind(store),
    delete: async id => { if (id === rows[0]!.id) throw new Error("source retirement refused"); return await store.delete(id); }
  };
  const first = await sweepLegacyOperationalLessons(interrupted, { fallbackAgentId: "unused" });
  expect(first.failures.length).toBeGreaterThan(0);
  await sweepLegacyOperationalLessons(new FileMemoryStore(file), { fallbackAgentId: "unused" });
  const records = await new FileMemoryStore(file).list();
  expect(records).toHaveLength(1);
  expect(records[0]?.metadata?.operationalLessonOccurrences).toBe(3);
});

it("successful refresh reopens as one record with both real observations", async () => {
  const { file, store } = await fixture();
  const refreshed = await recordOperationalLesson(store, input);
  expect(refreshed.outcome).toBe("refreshed");
  expect(refreshed.occurrences).toBe(2);
  expect(await new FileMemoryStore(file).list()).toEqual([refreshed.record]);
});

it("reports a cleanup failure while retaining both the original and committed replacement", async () => {
  const { file, store, first } = await fixture();
  const refusingDelete: MemoryStore = {
    list: store.list.bind(store), search: store.search.bind(store), put: store.put.bind(store),
    delete: async () => { throw new Error("cleanup refused"); }
  };
  await expect(recordOperationalLesson(refusingDelete, input)).rejects.toThrow("cleanup refused");
  const records = await new FileMemoryStore(file).list();
  expect(records).toHaveLength(2);
  expect(records).toContainEqual(first.record);
  expect(records.map(record => record.metadata?.operationalLessonOccurrences).sort()).toEqual([1, 2]);
});

it.each(["delete", "ack"])("a reopened next observation recovers a %s failure duplicate without losing its highest count", async failure => {
  const { file, store } = await fixture();
  const interrupted: MemoryStore = {
    list: store.list.bind(store), search: store.search.bind(store),
    put: async (...args) => {
      const record = await store.put(...args);
      if (failure === "ack") throw new Error("committed write acknowledgment lost");
      return record;
    },
    delete: async (...args) => {
      if (failure === "delete") throw new Error("cleanup refused");
      return await store.delete(...args);
    }
  };
  await expect(recordOperationalLesson(interrupted, input)).rejects.toThrow();
  expect(await new FileMemoryStore(file).list()).toHaveLength(2);
  const next = await recordOperationalLesson(new FileMemoryStore(file), input);
  expect(next.occurrences).toBe(3);
  expect(await new FileMemoryStore(file).list()).toEqual([next.record]);
});

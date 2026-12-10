import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { FileMemoryStore } from "./stores/memory.js";
import { planOperationalLessonSweep, sweepLegacyOperationalLessons } from "./memory-operational-lesson-sweep.js";
import { OMEGA_OPERATIONAL_LESSON_PROTOCOL, operationalLessonFingerprint } from "./memory-operational-lessons.js";
import { purgeExpired } from "./memory-expired-purge.js";

const dirs: string[] = [];
const content = "AVOID: command `file_read` FAILED with ENOENT.";
const provenance = { protocol: "omega-embodied-failure-memory/v0", polarity: "failure", ok: false, toolName: "file_read", toolCallId: "call-1" };
async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-lesson-provenance-")); dirs.push(dir);
  const file = path.join(dir, "memory.json"); return { file, store: new FileMemoryStore(file) };
}
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

it("leaves human AVOID text and failure-tag-only records untouched and reports ambiguity", async () => {
  const { file, store } = await fixture();
  const human = await store.put({ scope: "workspace", workspaceId: "ws", content: "AVOID: never deploy on Fridays.", tags: ["policy"], importance: 0.9 });
  const unproven = await store.put({ scope: "workspace", workspaceId: "ws", content, tags: ["failure"], importance: 0.9 });
  const plan = await planOperationalLessonSweep(store);
  expect(plan.candidates).toHaveLength(0);
  expect(plan).toMatchObject({ ambiguous: [{ record: { id: human.id } }, { record: { id: unproven.id } }] });
  expect((await sweepLegacyOperationalLessons(store, { fallbackAgentId: "a" })).migrated).toBe(0);
  expect(await new FileMemoryStore(file).list()).toEqual([human, unproven]);
});

it("migrates proven duplicate observations while preserving explicit agent ownership", async () => {
  const { file, store } = await fixture();
  for (const agentId of ["a", "a", "b"]) {
    await store.put({ scope: "workspace", workspaceId: "ws", agentId, content, tags: ["failure"], importance: 0.9, metadata: provenance });
  }
  const result = await sweepLegacyOperationalLessons(store, { fallbackAgentId: "unused" });
  expect(result.failures).toEqual([]);
  const records = await new FileMemoryStore(file).list();
  expect(records).toHaveLength(2);
  expect(records.find(r => r.agentId === "a")?.metadata?.operationalLessonOccurrences).toBe(2);
  expect(records.find(r => r.agentId === "b")?.metadata?.operationalLessonOccurrences).toBe(1);
});

it.each([
  { tags: ["user-fact"], metadata: {} },
  { tags: ["customer-authored"], metadata: {} },
  { tags: [], metadata: { via: "tui-remember" } },
  { tags: [], metadata: { via: "slash-remember" } },
  { tags: [], metadata: { provenance: { protocol: "omega-memory-provenance/v0", source: "user", writtenAt: "2026-01-01T00:00:00Z" } } }
])("explicit human marker overrides matching operational stamps and indirect dedupe", async marker => {
  const { file, store } = await fixture();
  const human = await store.put({ scope: "agent", agentId: "a", content, importance: 0.9,
    tags: [...marker.tags, "operational-lesson"], metadata: { ...provenance,
      operationalLessonProtocol: OMEGA_OPERATIONAL_LESSON_PROTOCOL,
      operationalLessonFingerprint: operationalLessonFingerprint(content), operationalLessonOccurrences: 1,
      expiresAt: "2020-01-01T00:00:00Z", ...marker.metadata } });
  await store.put({ scope: "workspace", workspaceId: "ws", agentId: "a", content, tags: ["failure"], importance: 0.9, metadata: provenance });
  await sweepLegacyOperationalLessons(store, { fallbackAgentId: "unused" });
  await purgeExpired(store, { apply: true });
  expect((await new FileMemoryStore(file).list()).find(r => r.id === human.id)).toEqual(human);
});

it("incomplete or internally contradictory operational metadata does not authorize migration", async () => {
  const { store } = await fixture();
  for (const metadata of [{ protocol: provenance.protocol }, { ...provenance, ok: true }, { ...provenance, toolCallId: "" }]) {
    await store.put({ scope: "workspace", workspaceId: "ws", content, tags: ["operational-lesson"], importance: 0.9, metadata });
  }
  expect((await planOperationalLessonSweep(store)).candidates).toEqual([]);
});

it.each([
  { operationalLessonFingerprint: "wrong" },
  { operationalLessonOccurrences: 0 },
  { operationalLessonOccurrences: "30" },
  { ...provenance, ok: true },
  { expiresAt: "invalid" }
])("leaves conflicting native envelopes untouched rather than treating repair as a new observation", async conflicting => {
  const { file, store } = await fixture();
  const original = await store.put({ scope: "agent", agentId: "a", content, importance: 0.45,
    tags: ["operational-lesson"], metadata: {
      operationalLessonProtocol: OMEGA_OPERATIONAL_LESSON_PROTOCOL,
      operationalLessonFingerprint: operationalLessonFingerprint(content), operationalLessonOccurrences: 30,
      expiresAt: "2099-01-01T00:00:00Z", ...conflicting } });
  const plan = await planOperationalLessonSweep(store);
  expect(plan.candidates).toEqual([]);
  expect(plan.ambiguous).toHaveLength(1);
  await sweepLegacyOperationalLessons(store, { fallbackAgentId: "unused" });
  await purgeExpired(store, { apply: true });
  expect(await new FileMemoryStore(file).list()).toEqual([original]);
});

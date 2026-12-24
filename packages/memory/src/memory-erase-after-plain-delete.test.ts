import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  MEMORY_ERASED_KEYED_COPY_REASON,
  verifiablyDeleteMemory,
  type MemoryDeletionReceipt,
} from "./memory-deletion.js";
import { FileMemoryStore } from "./stores/memory.js";
// The first erase after a plain delete judges a copy of the text as every later one does. Synthetic data only.
const TEXT = "SYNTH the kayak is red";
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
async function openStore(): Promise<{ readonly file: string; readonly store: FileMemoryStore }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-plain-delete-erase-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  return { file, store: new FileMemoryStore(file) };
}
const note = (ownerId: string, sessionId: string, content = TEXT) => ({
  scope: "session" as const,
  ownerId,
  sessionId,
  content,
  tags: [],
  importance: 0.5,
});
const verdict = ({ found, deleted, verified, auditVerificationReason }: MemoryDeletionReceipt) => ({
  found,
  deleted,
  verified,
  auditVerificationReason,
});
describe("the first erase after a plain delete", () => {
  it.each(["the same store object", "a store opened again"])(
    "is not verified while another record of the same person holds the text, and is once that record is erased (%s)",
    async (which) => {
      const { file, store } = await openStore();
      const gone = await store.put(note("dana", "s1"));
      const holder = await store.put(note("dana", "s2"));
      await store.delete(gone.id);
      const later = which === "a store opened again" ? new FileMemoryStore(file) : store;
      const first = await verifiablyDeleteMemory(later, gone.id);
      expect(first.auditEntriesRedacted, "the text was still in the log").toBeGreaterThan(0);
      expect(verdict(first)).toEqual({
        found: false,
        deleted: false,
        verified: false,
        auditVerificationReason: MEMORY_ERASED_KEYED_COPY_REASON,
      });
      expect(
        verdict(await verifiablyDeleteMemory(later, gone.id)),
        "the second erase gives the same answer",
      ).toEqual(verdict(first));
      expect((await verifiablyDeleteMemory(later, holder.id)).verified).toBe(true);
      expect((await verifiablyDeleteMemory(later, gone.id)).verified).toBe(true);
    },
  );
  it("is verified when nothing else holds the text, and says nothing about the same words of another person", async () => {
    const { store } = await openStore();
    const gone = await store.put(note("dana", "s1"));
    const other = await store.put(note("lee", "s9"));
    await store.put(note("dana", "s2", "SYNTH the canoe is yellow"));
    await store.delete(gone.id);
    const first = await verifiablyDeleteMemory(store, gone.id);
    expect(verdict(first)).toEqual({
      found: false,
      deleted: false,
      verified: true,
      auditVerificationReason: undefined,
    });
    expect(JSON.stringify(first)).not.toContain(other.id);
  });
});

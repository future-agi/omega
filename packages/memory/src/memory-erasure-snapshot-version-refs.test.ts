/**
 * F1 (security lens, rulings 3 and 4): a verified erase removes the record's tags and content fingerprint from the version refs inside
 * `snapshot.*` operation-log entries, and from every later `exportSnapshot()`. A tombstone's soft-delete redaction does the same.
 * Every object with the erased id inside a snapshot entry keeps only what a redacted `record.put` keeps: the id and the redacted mark.
 * Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
async function filePath(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-erase-version-refs-"));
  dirs.push(dir);
  return path.join(dir, "memory.json");
}

const TAG_CANARY = "tag-ERASURE_CANARY_2";
const CONTENT_CANARY = "Bo keeps ERASURE_CANARY_3 under the stairs";
const base = { kind: "semantic" as const, scope: "workspace" as const, workspaceId: "w", importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const fast = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
type Store = InstanceType<typeof FileMemoryStore> | InstanceType<typeof InMemoryMemoryStore>;

/** Every object with `id === id` anywhere inside `value`. */
function objectsWithId(value: unknown, id: string, out: Record<string, unknown>[] = []): Record<string, unknown>[] {
  if (Array.isArray(value)) { for (const item of value) objectsWithId(item, id, out); return out; }
  if (value === null || typeof value !== "object") return out;
  const object = value as Record<string, unknown>;
  if (object.id === id) out.push(object);
  for (const item of Object.values(object)) objectsWithId(item, id, out);
  return out;
}

/** The version-ref fingerprints a snapshot entry held for `id` before the erase. */
async function fingerprintsOf(store: Store, id: string): Promise<string[]> {
  const snapshots = (await store.listOperations()).filter((op) => op.kind.startsWith("snapshot."));
  return objectsWithId(snapshots, id).map((object) => object.fingerprint).filter((fp): fp is string => typeof fp === "string");
}

/** No tag, fingerprint or content of Bo survives; every object with Bo's id is the redacted form. */
function expectScrubbed(where: string, value: unknown, id: string, fingerprints: readonly string[]): void {
  const text = JSON.stringify(value);
  expect(text, `${where}: the tag canary`).not.toContain(TAG_CANARY);
  expect(text, `${where}: the content canary`).not.toContain("ERASURE_CANARY_3");
  for (const fp of fingerprints) expect(text, `${where}: the version-ref fingerprint`).not.toContain(`"${fp}"`);
  for (const object of objectsWithId(value, id)) expect(object, `${where}: an object with the erased id`).toEqual({ id, redacted: true });
}

async function seeded(store: Store) {
  await store.put({ ...base, content: "Ana likes tea", tags: ["Ana"] });
  const bo = await store.put({ ...base, content: CONTENT_CANARY, tags: [TAG_CANARY, "Bo"] });
  await store.exportSnapshot();
  const fingerprints = await fingerprintsOf(store, bo.id);
  expect(fingerprints.length, "the snapshot entry held a version ref for Bo").toBeGreaterThan(0);
  expect(JSON.stringify(await store.listOperations())).toContain(TAG_CANARY);
  return { bo, fingerprints };
}

const KINDS = [
  { name: "InMemoryMemoryStore", make: async () => ({ store: new InMemoryMemoryStore() as Store, file: undefined as string | undefined }) },
  { name: "FileMemoryStore", make: async () => { const file = await filePath(); return { store: new FileMemoryStore(file) as Store, file }; } }
] as const;

describe("F1: a verified erase scrubs the version refs in snapshot entries", () => {
  for (const kind of KINDS) {
    for (const parked of [false, true]) {
      it(`F1-${kind.name}-${parked ? "parked" : "live"}: no tag, fingerprint or content of the erased record stays in the op log or a later export`, async () => {
        const { store, file } = await kind.make();
        const { bo, fingerprints } = await seeded(store);
        if (parked) await store.tombstone(bo.id, { reason: "decay-eviction" });
        expect(await verifiablyDeleteMemory(store, bo.id, fast)).toMatchObject({ verified: true });
        expectScrubbed("listOperations", await store.listOperations(), bo.id, fingerprints);
        expectScrubbed("exportSnapshot", await store.exportSnapshot(), bo.id, fingerprints);
        if (file !== undefined) {
          const reopened = new FileMemoryStore(file);
          expectScrubbed("reopened listOperations", await reopened.listOperations(), bo.id, fingerprints);
          expectScrubbed("reopened exportSnapshot", await reopened.exportSnapshot(), bo.id, fingerprints);
        }
      });
    }
    it(`F1-${kind.name}-tombstone: a tombstone's soft-delete redaction scrubs the version refs too`, async () => {
      const { store, file } = await kind.make();
      const { bo, fingerprints } = await seeded(store);
      await store.tombstone(bo.id, { reason: "decay-eviction" });
      expectScrubbed("listOperations", await store.listOperations(), bo.id, fingerprints);
      expectScrubbed("exportSnapshot", await store.exportSnapshot(), bo.id, fingerprints);
      if (file !== undefined) expectScrubbed("reopened listOperations", await new FileMemoryStore(file).listOperations(), bo.id, fingerprints);
      // The record comes back whole: the redaction touched the op log, not the parked copy.
      const back = await store.restore(bo.id);
      expect(back?.tags).toEqual([TAG_CANARY, "Bo"]);
    });
  }
});

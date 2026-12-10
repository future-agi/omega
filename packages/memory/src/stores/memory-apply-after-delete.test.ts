// FileMemoryStore.applyTemporalEnvelope read the record BEFORE the
// file lock and set it unconditionally inside it. flush re-reads the file under the lock, so a delete that another
// instance made while the write waited for the lock is seen and then overwritten: the deleted record comes back.
// (A delete made BEFORE the call is already seen by load(), stores/memory.ts:3634-3640; the race is the window
// between that read and the lock.) A user-deleted record must stay deleted whatever an operator import, a rest-cycle
// apply or a supersession does at the same time.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBitemporalEnvelope } from "../temporal/index.js";
import { FileMemoryStore } from "./memory.js";

const fileStore = (file: string, options: ConstructorParameters<typeof FileMemoryStore>[1] = {}): FileMemoryStore => new FileMemoryStore(file, { ...options, encryption: false });

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

async function memoryFile(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-apply-after-delete-"));
  dirs.push(dir);
  return path.join(dir, "memory.json");
}

const note = (content: string) => ({ scope: "org" as const, orgId: "acme", content, tags: [], importance: 0.5 });
const envelope = () => createBitemporalEnvelope({ validFrom: "2026-01-01T00:00:00.000Z", recordedAt: "2026-01-02T00:00:00.000Z" });

async function idsOnDisk(file: string): Promise<Set<string>> {
  const document = JSON.parse(await readFile(file, "utf8")) as { records: { id: string }[] };
  return new Set(document.records.map((record) => record.id));
}

const onDisk = async (file: string, id: string): Promise<boolean> => (await idsOnDisk(file)).has(id);
const listed = async (file: string, id: string): Promise<boolean> => (await fileStore(file).list("org")).some((record) => record.id === id);

/**
 * Opens the race window deterministically: the next `flush` on `writer` first lets `deleter` delete `id`, then takes
 * the lock. So the writer has already read the record (after its own load) and the delete lands before the lock.
 */
function deleteBeforeTheLock(writer: FileMemoryStore, deleter: FileMemoryStore, id: string): void {
  const store = writer as unknown as { flush: (...args: unknown[]) => Promise<void> };
  const original = store.flush.bind(writer);
  store.flush = async (...args: unknown[]) => {
    store.flush = original;
    expect(await deleter.delete(id)).toBe(true);
    return original(...args);
  };
}

async function twoInstances(content: string) {
  const file = await memoryFile();
  const writer = fileStore(file);
  const deleter = fileStore(file);
  const saved = await writer.put(note(content));
  await writer.list("org");
  await deleter.list("org");
  return { file, writer, deleter, saved };
}

describe("FileMemoryStore.applyTemporalEnvelope never writes back a record another instance deleted", () => {
  it("applyTemporalEnvelope after another instance's delete leaves the record deleted", async () => {
    const { file, writer, deleter, saved } = await twoInstances("Refunds need a ticket id.");
    expect(await deleter.delete(saved.id)).toBe(true);
    expect(await writer.applyTemporalEnvelope(saved.id, envelope())).toBeUndefined();
    expect(await onDisk(file, saved.id)).toBe(false);
    expect(await listed(file, saved.id)).toBe(false);
  });

  it("applyTemporalEnvelope whose record is deleted while it waits for the lock leaves it deleted", async () => {
    const { file, writer, deleter, saved } = await twoInstances("Deploys need the staging smoke test first.");
    deleteBeforeTheLock(writer, deleter, saved.id);
    expect(await writer.applyTemporalEnvelope(saved.id, envelope())).toBeUndefined();
    expect(await onDisk(file, saved.id)).toBe(false);
    expect(await listed(file, saved.id)).toBe(false);
  });

  it("concurrent deletes and temporal envelopes from instances that loaded the records: no deleted id is on disk", async () => {
    const file = await memoryFile();
    const stores = [fileStore(file), fileStore(file), fileStore(file)];
    const victims = [];
    for (let i = 0; i < 6; i += 1) victims.push(await stores[0]!.put(note(`victim ${i}`)));
    for (const store of stores) await store.list("org");
    const settled = await Promise.allSettled([
      ...victims.map((victim) => stores[0]!.delete(victim.id).then((deleted) => (deleted ? victim.id : undefined))),
      ...victims.map((victim, i) => stores[(i % 2) + 1]!.applyTemporalEnvelope(victim.id, envelope()).then(() => undefined))
    ]);
    const deletedIds = settled.flatMap((result) => (result.status === "fulfilled" && result.value !== undefined ? [result.value] : []));
    expect(deletedIds.length).toBe(victims.length);
    for (const id of deletedIds) expect(await onDisk(file, id)).toBe(false);
  });
});

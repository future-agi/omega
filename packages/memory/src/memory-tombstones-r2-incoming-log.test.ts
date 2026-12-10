/**
 * Lens round 3 (security), F-3 (P3): an incoming log that names a PARKED id (no record) puts the parked record's text into `memory.json`,
 * `listOperations()` and `exportSnapshot()` until a tombstone-API open scrubs it. `importPortableState` and `restoreSnapshot`
 * (plain and with `replaceOperations`) scrub the parked ids' text out of what they bring in, in the same publish, as they do for an erased id.
 * Synthetic fixtures (Ana, Cy); canaries ERASURE_CANARY_<n>.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore } from "./stores/memory.js";
import { memoryParkedIds } from "./stores/memory-tombstones.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const ANA = "Ana waters the ferns ERASURE_CANARY_71";
const CY = "Cy hides the boathouse key ERASURE_CANARY_73";
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, metadata: { omegaRetentionClass: "operational" } };

async function directory(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-r2-incoming-log-"));
  dirs.push(dir);
  return dir;
}

/** Ana parked in a store (her log text redacted there), Cy live; the log entries that named Ana whole, taken before she was parked. */
async function parkedWithOutsideLog() {
  const dir = await directory();
  const file = path.join(dir, "memory.json");
  const open = () => new FileMemoryStore(file, { embedder: null, encryption: false });
  const store = open();
  const ana = await store.put({ ...base, content: ANA, tags: ["Ana", "tag-ERASURE_CANARY_81"] });
  const cy = await store.put({ ...base, content: CY, tags: ["Cy"] });
  const whole = (await store.listOperations()).map((operation, index) => ({ ...operation, id: `memop_outside_${index}` })); // text of Ana and Cy
  expect(JSON.stringify(whole), "the fixture holds Ana's text").toContain("ERASURE_CANARY_71");
  await store.tombstone(ana.id, { reason: "decay-eviction" });
  expect(memoryParkedIds(open()).has(ana.id)).toBe(true);
  // A second store that held Ana live and deleted her: its export has her id and text in the log and no record of her.
  const otherFile = path.join(await directory(), "memory.json");
  const other = new FileMemoryStore(otherFile, { embedder: null, encryption: false });
  await other.importPortableState({ records: [ana], blocks: [], links: [], operations: [] });
  await other.delete(ana.id);
  const bundle = await other.exportSnapshot();
  expect(bundle.records.some((record) => record.id === ana.id), "no record of Ana in the bundle").toBe(false);
  expect(JSON.stringify(bundle.operations), "the bundle's log holds Ana's text").toContain("ERASURE_CANARY_71");
  return { dir, file, open, ana, cy, whole, bundle };
}

/** Where Ana's text is, read from a fresh view and from the document's bytes. */
async function leaks(held: { file: string; open: () => FileMemoryStore }): Promise<string[]> {
  const view = held.open();
  const where: [string, string][] = [
    ["listOperations", JSON.stringify(await view.listOperations())],
    ["exportSnapshot", JSON.stringify(await view.exportSnapshot())],
    ["document", await readFile(held.file, "utf8")]
  ];
  return where.filter(([, text]) => text.includes("ERASURE_CANARY_71") || text.includes("ERASURE_CANARY_81")).map(([name]) => name);
}

describe("R2-F-3: an incoming log scrubs the text of a parked id", () => {
  it("R2-F-3-import: importPortableState with a log that names a parked id leaves no text of it in the log, an export or the document", async () => {
    const held = await parkedWithOutsideLog();
    await held.open().importPortableState({ records: [], blocks: [], links: [], operations: held.whole.filter((operation) => operation.memoryId === held.ana.id) });
    expect(await leaks(held)).toEqual([]);
    expect(memoryParkedIds(held.open()).has(held.ana.id), "Ana stays parked").toBe(true);
  });

  it("R2-F-3-restore-replace: restoreSnapshot with replaceOperations and a log that names a parked id leaves no text of it", async () => {
    const held = await parkedWithOutsideLog();
    await held.open().restoreSnapshot(held.bundle, { replaceOperations: true });
    expect(await leaks(held)).toEqual([]);
    expect(memoryParkedIds(held.open()).has(held.ana.id), "Ana stays parked").toBe(true);
  });

  it("R2-F-3-restore-plain: restoreSnapshot without replaceOperations leaves no text of a parked id in the snapshot.restore entry", async () => {
    const held = await parkedWithOutsideLog();
    await held.open().restoreSnapshot(held.bundle);
    expect(await leaks(held)).toEqual([]);
  });

  it("R2-F-3-live-keeps-its-log: a log that names a live record keeps that record's own history", async () => {
    const held = await parkedWithOutsideLog();
    await held.open().importPortableState({ records: [], blocks: [], links: [], operations: held.whole.filter((operation) => operation.memoryId === held.cy.id) });
    expect(JSON.stringify(await held.open().listOperations())).toContain("ERASURE_CANARY_73");
  });
});

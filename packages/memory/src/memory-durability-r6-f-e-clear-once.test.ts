/**
 * R6 durability line, F-E (ruling I3): the operator's clear of damaged sidecars counts the entries once, inside its locked step, and removes exactly those
 * (an entry that appears after the audit entry is published stays for the next clear, so `cleared` never exceeds the audited count); an entry it cannot
 * remove gives a value-free error (no path, no name); and a path with no memory document is refused, with no document and no key created.
 * Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore } from "./stores/memory.js";
import { clearDamagedSidecars } from "./stores/memory-tombstones.js";
import { onDocumentPublished } from "./memory-file-durability.js";

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) { try { for (const entry of readdirSync(dir, { recursive: true }) as string[]) { try { chmodSync(path.join(dir, entry), 0o700); } catch { /* gone */ } } } catch { /* gone */ } }
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const ANA = "Ana waters the ferns ERASURE_CANARY_81";
const BO = "Bo keeps the spare key ERASURE_CANARY_82";
const TAIL = ".tombstones.json.damaged-";
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, tags: [] as string[], metadata: { omegaRetentionClass: "operational" } };

async function fresh() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-r6-fe-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const damaged = (hex: string) => path.join(dir, `memory.json${TAIL}${hex}`);
  return { dir, file, damaged, open: () => new FileMemoryStore(file, { embedder: null, selector: null, encryption: false } as never) };
}
const damagedNames = (dir: string) => readdirSync(dir).filter((name) => name.includes(TAIL)).sort();
const clearedEntries = (file: string) => ((JSON.parse(readFileSync(file, "utf8")) as { operations: { metadata?: Record<string, unknown> }[] }).operations).filter((operation) => operation.metadata?.op === "damaged_sidecar_cleared");

describe("R6 F-E: the clear removes exactly the entries it counted in its locked step", () => {
  it("an entry that appears after the audit entry is published is not removed, and cleared equals the audited count", async () => {
    const at = await fresh();
    const store = at.open();
    await store.put({ ...base, content: ANA });
    writeFileSync(at.damaged("1111111111111111"), `{"tombstones": [{"record": {"content": "${BO}"`);
    writeFileSync(at.damaged("2222222222222222"), `{"tombstones": [`);
    const late = at.damaged("3333333333333333");
    let armed = true;
    const stop = onDocumentPublished(() => { if (!armed) return; armed = false; writeFileSync(late, `{"tombstones": [`); }); // lands right after the clear's audit publish
    let result;
    try { result = await clearDamagedSidecars(store, { actorKind: "operator" }); } finally { stop(); }
    expect(armed, "the clear published its audit entry").toBe(false);
    expect(clearedEntries(at.file).map((entry) => entry.metadata), "the audit entry counts the two entries the locked step saw").toEqual([{ op: "damaged_sidecar_cleared", count: 2, actorKind: "operator" }]);
    expect(result, "the clear removes exactly the counted entries").toEqual({ count: 2, cleared: 2 });
    expect(damagedNames(at.dir), "the entry that appeared after the publish stays for the next clear").toEqual([path.basename(late)]);
  });

  it("an entry the process cannot remove gives a value-free error: no path, no damaged name, no errno path field", async () => {
    if (process.getuid?.() === 0) return; // a root process removes through any mode
    const at = await fresh();
    const store = at.open();
    await store.put({ ...base, content: ANA });
    const locked = at.damaged("4444444444444444");
    mkdirSync(path.join(locked, "inner"), { recursive: true });
    writeFileSync(path.join(locked, "inner", "held.txt"), BO);
    chmodSync(path.join(locked, "inner"), 0o500); // the file inside cannot be removed
    let caught: unknown;
    try { await clearDamagedSidecars(store, { actorKind: "operator" }); } catch (error) { caught = error; }
    chmodSync(path.join(locked, "inner"), 0o700);
    expect(caught, "a failed removal rejects").toBeInstanceOf(Error);
    const error = caught as Error & { path?: unknown; dest?: unknown };
    for (const secret of [at.dir, "damaged-", "4444444444444444", "held.txt", "inner", "ERASURE_CANARY"]) expect(error.message, `the error holds no ${secret.slice(0, 12)}`).not.toContain(secret);
    expect(error.path, "the error carries no path field").toBeUndefined();
    expect(JSON.stringify(error), "the serialized error holds no path").not.toContain(at.dir);
    expect(String(error.stack ?? "").split("\n")[0], "the stack's first line holds no path").not.toContain(at.dir);
  });
});

describe("R6 F-E: a path with no memory document is refused", () => {
  for (const options of [{ encryption: false }, {}] as const) {
    const posture = "encryption" in options ? "clear-text" : "default (sealed)";
    it(`a ${posture} store with no document: the clear is refused, the damaged entry stays, and no document or key is created`, async () => {
      const at = await fresh();
      writeFileSync(at.damaged("5555555555555555"), `{"tombstones": [`);
      const store = new FileMemoryStore(at.file, { embedder: null, selector: null, ...options } as never);
      await expect(clearDamagedSidecars(store, { actorKind: "operator" }), "a clear with no document is refused").rejects.toBeInstanceOf(Error);
      expect(readdirSync(at.dir), "nothing is created and nothing is removed").toEqual([path.basename(at.damaged("5555555555555555"))]);
      expect(existsSync(at.file), "no document is created").toBe(false);
    });
  }

  it("a dry run with no document is refused as well and creates nothing", async () => {
    const at = await fresh();
    writeFileSync(at.damaged("6666666666666666"), `{"tombstones": [`);
    await expect(clearDamagedSidecars(at.open(), { actorKind: "operator", dryRun: true })).rejects.toBeInstanceOf(Error);
    expect(readdirSync(at.dir)).toEqual([path.basename(at.damaged("6666666666666666"))]);
  });

  it("the refusal is value-free", async () => {
    const at = await fresh();
    writeFileSync(at.damaged("7777777777777777"), `{"tombstones": [`);
    const caught = await clearDamagedSidecars(new FileMemoryStore(at.file), { actorKind: "operator" }).then(() => undefined, (error: unknown) => error);
    expect(caught).toBeInstanceOf(Error);
    for (const secret of [at.dir, "damaged-", "7777777777777777"]) expect((caught as Error).message).not.toContain(secret);
  });
});

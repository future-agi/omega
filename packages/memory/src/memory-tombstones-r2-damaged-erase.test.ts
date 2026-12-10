/**
 * A damaged clear tombstone sidecar is moved aside to `<sidecar>.damaged-<16 hex>`, and that file cannot be parsed, so it cannot be redacted. It may
 * hold a parked or an erased record's text in clear. The store keeps such a file byte-identical through an erase, a purge and a locked open, and
 * publishes no removal entry. The receipt of `verifiablyDeleteMemory` is verified:false with physicalResidual:true and the machine reason
 * `damaged_sidecar_present` while any such entry exists, whatever it holds. The live and parked records are removed anyway. An operator's
 * `clearDamagedSidecars` removes the entries, and a later erase verifies. A sealed store refuses a damaged sidecar and does not move it.
 * Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>.
 */
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore, clearDamagedSidecars } from "./stores/memory.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const ANA = "Ana waters the ferns ERASURE_CANARY_81";
const BO = "Bo keeps the spare key ERASURE_CANARY_82";
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const clear = { encryption: false };

async function fresh(options: object = clear) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-r2-damaged-erase-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  return { dir, file, sidecar: `${file}.tombstones.json`, open: () => new FileMemoryStore(file, { embedder: null, ...options }) };
}

const damagedNames = async (dir: string) => (await readdir(dir)).filter((name) => /^memory\.json\.tombstones\.json\.damaged-[0-9a-f]{16}$/.test(name));
/** The files in the store's directory that hold `needle`, but the record document itself (its erased list names the id, and a plain delete leaves older log text). */
const everyFileHolds = async (dir: string, needle: string): Promise<string[]> => {
  const held: string[] = [];
  for (const name of await readdir(dir)) if (name !== "memory.json" && (await readFile(path.join(dir, name)).catch(() => Buffer.alloc(0))).includes(needle)) held.push(name);
  return held;
};
const removedEntries = async (store: InstanceType<typeof FileMemoryStore>) => (await store.listOperations()).filter((operation) => operation.metadata?.op === "damaged_sidecar_removed");
const escapedUnits = (text: string, upper = false) => Array.from(text, (_, index) => `\\u${upper ? text.charCodeAt(index).toString(16).padStart(4, "0").toUpperCase() : text.charCodeAt(index).toString(16).padStart(4, "0")}`).join("");

/** A moved-aside file that an earlier parked copy of Ana left: her text (and, when `withId`, her id) in a file that does not parse. */
async function planted(at: Awaited<ReturnType<typeof fresh>>, id: string, name: string, withId: boolean, text = ANA) {
  const file = `${at.sidecar}.damaged-${name}`;
  await writeFile(file, `{"tombstones": [{"record": {${withId ? `"id": "${id}", ` : ""}"content": "${text}", "tags": ["Ana"]}, "tomb`, { mode: 0o600 });
  return file;
}

/** What every receipt over a damaged entry reports: not verified, a residual with the machine reason, and no path, file name or text. */
function expectResidual(receipt: Awaited<ReturnType<typeof verifiablyDeleteMemory>>, dir: string) {
  expect(receipt.verified).toBe(false);
  expect(receipt.physicalResidual).toBe(true);
  expect(receipt.physicalResidualReason).toBe("damaged_sidecar_present");
  const json = JSON.stringify(receipt);
  for (const leak of ["ERASURE_CANARY", dir, ".damaged-", "tombstones.json"]) expect(json).not.toContain(leak);
}
/** The files other than the record document and the planted `keep` file that hold `needle`. */
const heldOutside = async (dir: string, needle: string, keep: string[]) => (await everyFileHolds(dir, needle)).filter((name) => !keep.includes(name));
const bytesOf = (file: string) => readFile(file);

describe("R2-P3b-erase: a damaged entry stays through an erase and makes the receipt unverified", () => {
  it("a moved-aside file holding Ana's text with her id bytes corrupted stays byte-identical through her erase; the live record is removed and the receipt is residual", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    const file = await planted(at, ana.id, "0123456789abcdef", false);
    const before = await bytesOf(file);
    expect(await everyFileHolds(at.dir, ana.id)).toEqual([]); // the planted file does not hold her id
    const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
    expect(receipt.deleted).toBe(true);
    expectResidual(receipt, at.dir);
    expect(await damagedNames(at.dir)).toEqual(["memory.json.tombstones.json.damaged-0123456789abcdef"]);
    expect(Buffer.compare(await bytesOf(file), before)).toBe(0);
    expect(await at.open().get(ana.id)).toBeUndefined();
    expect(await heldOutside(at.dir, "ERASURE_CANARY_81", [path.basename(file)])).toEqual([]);
    expect(await removedEntries(at.open())).toEqual([]);
  });

  it("the parked copy of Ana is removed by her erase while a moved-aside file that lost her id stays; the receipt is residual", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    await store.tombstone(ana.id, { reason: "decay-eviction" });
    const file = await planted(at, ana.id, "0123456789abcdef", false);
    const before = await bytesOf(file);
    const receipt = await verifiablyDeleteMemory(at.open(), ana.id, FAST);
    expectResidual(receipt, at.dir);
    expect((await at.open().listTombstones()).map((entry) => entry.record.id)).not.toContain(ana.id);
    expect(await heldOutside(at.dir, "ERASURE_CANARY_81", [path.basename(file)])).toEqual([]);
    expect(await damagedNames(at.dir)).toEqual(["memory.json.tombstones.json.damaged-0123456789abcdef"]);
    expect(Buffer.compare(await bytesOf(file), before)).toBe(0);
    expect(await removedEntries(at.open())).toEqual([]);
  });

  it("a damaged sidecar that was moved aside by the store stays after Ana's verifiable erase, the receipt is unverified, and an operator's clear lets a later erase verify", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    await store.tombstone(ana.id, { reason: "decay-eviction" });
    const record = await readFile(at.sidecar, "utf8");
    await writeFile(at.sidecar, `${record.slice(0, 30)}${record.slice(45)}`, { mode: 0o600 }); // damaged: text and id stay in the rest
    await store.listTombstones(); // the locked step moves it aside
    const [moved] = await damagedNames(at.dir);
    const movedFile = path.join(at.dir, moved!);
    const before = await bytesOf(movedFile);
    expect(before.toString("utf8")).toContain(ana.id);
    const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
    expectResidual(receipt, at.dir);
    expect(await damagedNames(at.dir)).toEqual([moved]);
    expect(Buffer.compare(await bytesOf(movedFile), before)).toBe(0);
    expect(await removedEntries(at.open())).toEqual([]);
    const cleared = await clearDamagedSidecars(store, { actorKind: "operator" });
    expect(cleared.cleared).toBe(1);
    expect(await damagedNames(at.dir)).toEqual([]);
    const bo = await store.put({ ...base, content: BO, tags: [] });
    const later = await verifiablyDeleteMemory(store, bo.id, FAST);
    expect(later.verified).toBe(true);
    expect(later.physicalResidual).toBe(false);
  });

  it("the receipt is not verified while a file moved aside still holds the erased id", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    const redact = store.redactMemoryOperations.bind(store);
    let file = "";
    (store as unknown as { redactMemoryOperations: unknown }).redactMemoryOperations = async (id: string, options?: object) => {
      const count = await redact(id, options);
      file = await planted(at, ana.id, "aaaaaaaaaaaaaaaa", true); // a file that appears after the erase and before the receipt re-reads the store
      return count;
    };
    const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
    expect(receipt.deleted).toBe(true);
    expect(receipt.verified).toBe(false);
    expect(receipt.physicalResidual).toBe(true);
    await rm(file);
    (store as unknown as { redactMemoryOperations: unknown }).redactMemoryOperations = redact;
    expect((await verifiablyDeleteMemory(store, ana.id, FAST)).verified).toBe(true);
  });

  it("a text in JSON-escaped or \\uXXXX-escaped form in a moved-aside file stays, and the receipt is residual in every form", async () => {
    for (const form of ["json", "unicode", "unicode-upper"] as const) {
      const at = await fresh();
      const store = at.open();
      const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
      const text = form === "json" ? JSON.stringify(ANA).slice(1, -1) : escapedUnits(ANA, form === "unicode-upper");
      const file = await planted(at, ana.id, "0123456789abcdef", false, text);
      const before = await bytesOf(file);
      const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
      expect(receipt.deleted, form).toBe(true);
      expectResidual(receipt, at.dir);
      expect(await damagedNames(at.dir), form).toEqual(["memory.json.tombstones.json.damaged-0123456789abcdef"]);
      expect(Buffer.compare(await bytesOf(file), before), form).toBe(0);
      expect(await removedEntries(at.open()), form).toEqual([]);
    }
  });

  it("a moved-aside file that names neither the id nor the text stays like the one that holds Ana; the receipt is residual for both", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    const holder = await planted(at, ana.id, "0123456789abcdef", true);
    const holderBefore = await bytesOf(holder);
    const other = `${at.sidecar}.damaged-fedcba9876543210`;
    await writeFile(other, "not json at all, the weather is dry");
    const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
    expect(receipt.deleted).toBe(true);
    expectResidual(receipt, at.dir);
    expect(await damagedNames(at.dir)).toEqual(["memory.json.tombstones.json.damaged-0123456789abcdef", "memory.json.tombstones.json.damaged-fedcba9876543210"]);
    expect(await readFile(other, "utf8")).toBe("not json at all, the weather is dry");
    expect(Buffer.compare(await bytesOf(holder), holderBefore)).toBe(0);
    expect(await removedEntries(at.open())).toEqual([]);
    // the bit is store-wide: an id the store did not hold gets the same receipt shape
    const unknown = await verifiablyDeleteMemory(store, "mem_unheld", FAST);
    expectResidual(unknown, at.dir);
  });

  it("an erase that finds no file moved aside writes no entry", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: [] });
    expect(await store.delete(ana.id, { redactContent: true })).toBe(true);
    expect(await removedEntries(at.open())).toEqual([]);
  });

  it("a purge removes the parked copies and keeps every moved-aside file, the one that holds a purged record's text and an unrelated one, with no entry", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    const bo = await store.put({ ...base, content: BO, tags: [] });
    await store.tombstone(ana.id, { reason: "decay-eviction" });
    const holder = await planted(at, "mem_gone", "0123456789abcdef", false); // her text from an earlier parked copy, in a file that does not parse
    const unrelated = `${at.sidecar}.damaged-00000000000000aa`;
    await writeFile(unrelated, "{ unrelated");
    await store.tombstone(bo.id, { reason: "decay-eviction" });
    const holderBefore = await bytesOf(holder);
    expect(await store.purgeTombstones({ all: true })).toBe(2);
    expect(await store.listTombstones()).toEqual([]);
    expect(await heldOutside(at.dir, "ERASURE_CANARY_81", [path.basename(holder)])).toEqual([]);
    expect(await damagedNames(at.dir)).toEqual(["memory.json.tombstones.json.damaged-00000000000000aa", "memory.json.tombstones.json.damaged-0123456789abcdef"]);
    expect(Buffer.compare(await bytesOf(holder), holderBefore)).toBe(0);
    expect(await readFile(unrelated, "utf8")).toBe("{ unrelated");
    expect(await removedEntries(at.open())).toEqual([]);
  });

  it("the next locked open keeps a file moved aside that holds an id on the erased list, and a later erase is unverified", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: [] });
    expect(await store.delete(ana.id, { redactContent: true })).toBe(true);
    const file = `${at.sidecar}.damaged-1111111111111111`;
    await writeFile(file, `{"id":"${ana.id}"`);
    await at.open().listTombstones();
    expect(await damagedNames(at.dir)).toEqual(["memory.json.tombstones.json.damaged-1111111111111111"]);
    expect(await readFile(file, "utf8")).toBe(`{"id":"${ana.id}"`);
    expect(await removedEntries(at.open())).toEqual([]);
    expectResidual(await verifiablyDeleteMemory(at.open(), ana.id, FAST), at.dir);
  });

  it("a sealed store refuses a damaged sidecar and never moves it aside", async () => {
    const at = await fresh({});
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: [] });
    await store.tombstone(ana.id, { reason: "decay-eviction" });
    await writeFile(at.sidecar, "not an envelope, ERASURE_CANARY_84");
    await expect(store.listTombstones()).rejects.toBeDefined();
    expect(await damagedNames(at.dir)).toEqual([]);
    expect(await readFile(at.sidecar, "utf8")).toBe("not an envelope, ERASURE_CANARY_84");
  });
});

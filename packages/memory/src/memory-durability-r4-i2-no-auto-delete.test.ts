/**
 * R4 durability line, invariant I2: the store deletes no damaged entry (`<sidecar>.damaged-<16 hex>`) on its own. An erase, a purge, a tombstone, a restore and a
 * locked open by a fresh store object leave every such entry byte-identical and publish no `damaged_sidecar_removed` operation entry. The erase itself still removes
 * every live record; only the receipt says verified:false, reason damaged_sidecar_present. Covers A6 items N-4 and N-5(b), the kept r3 guards (P1-1, P1-2, S3-F2),
 * quarantine as it is today, and a source-level guard on the removed matching helpers.
 * Synthetic fixtures (Ana, Bo, Cy); canaries ERASURE_CANARY_<n>.
 */
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore } from "./stores/memory.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const ANA = "Ana waters the ferns ERASURE_CANARY_71";
const BO = "Bo keeps the spare key ERASURE_CANARY_72";
const CY = "Cy files the quarterly notes ERASURE_CANARY_73";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const tenantA = { orgId: "org-a", workspaceId: "w" };
const DAMAGED = "memory.json.tombstones.json.damaged-0123456789abcdef";

async function fresh(options: object = { encryption: false }) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-r4-i2-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  return { dir, file, sidecar: `${file}.tombstones.json`, damaged: path.join(dir, DAMAGED), open: () => new FileMemoryStore(file, { embedder: null, ...options } as unknown as StoreOptions) };
}
type Store = InstanceType<typeof FileMemoryStore>;
type PutInput = Parameters<Store["put"]>[0];
type StoreOptions = ConstructorParameters<typeof FileMemoryStore>[1];
type DeleteOptions = Parameters<Store["delete"]>[1];
type ViewBase = Parameters<typeof createTenantScopedMemoryStore>[0];
const reasonOf = (receipt: object): unknown => (receipt as { physicalResidualReason?: unknown }).physicalResidualReason;
const damagedNames = async (dir: string) => (await readdir(dir)).filter((name) => /\.tombstones\.json\.damaged-[0-9a-f]{16}$/.test(name)).sort();
/** The bytes of a file, or "(removed)" when the store deleted it, so a deleted entry fails with a readable message. */
const bytesOrRemoved = async (file: string): Promise<string> => readFile(file, "latin1").catch(() => "(removed)");
const removalEntries = async (store: Store) => (await store.listOperations()).filter((operation) => operation.metadata?.op === "damaged_sidecar_removed");

/** The damaged bodies that the r3 matching deleted: each holds Ana's erased id or text, and is cut as a crash leaves it. */
const bodies = {
  "her id as a whole JSON value": (id: string) => `{"version": 1, "tombstones": [{"record": {"id": "${id}"`,
  "24 or more characters of her content": () => `{"tombstones": [{"record": {"content": "${ANA}", "tags": ["x"]`,
  "Bo's org-b file that holds her id in metadata.ref": (id: string) => `{"tombstones": [{"record": {"id": "mem_bo_1", "orgId": "org-b", "workspaceId": "w", "content": "${BO}", "metadata": {"ref": "${id}"}`,
  "a mixed-scope file: Bo's complete record, then Ana's cut inside metadata": (id: string) => `{"tombstones": [{"record": {"id": "mem_bo_2", "orgId": "org-b", "workspaceId": "w", "content": "${BO}", "tags": []}}, {"record": {"id": "${id}", "orgId": "org-a", "workspaceId": "w", "metadata": {"omegaRetentionClass": "oper`,
  "a scope-less file that holds her 24-character prefix": () => `{"note": "${ANA.slice(0, 30)}`
} as const;
type BodyName = keyof typeof bodies;
const bodyNames = Object.keys(bodies) as BodyName[];

describe("I2: an erase removes every live record and deletes no damaged entry", () => {
  for (const name of bodyNames) {
    it(`a damaged file with ${name} survives Ana's erase byte-identical; the receipt is residual, no removal entry`, async () => {
      const at = await fresh();
      const store = at.open();
      const ana = await store.put({ ...base, orgId: "org-a", content: ANA, tags: ["Ana"] } as PutInput);
      const body = bodies[name](ana.id);
      await writeFile(at.damaged, body, { mode: 0o600 });
      const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
      expect(receipt.deleted, "the erase itself is not blocked").toBe(true);
      expect(await at.open().get(ana.id), "the live record is erased").toBeUndefined();
      expect(await bytesOrRemoved(at.damaged), "the damaged entry is byte-identical").toBe(body);
      expect(await damagedNames(at.dir)).toEqual([DAMAGED]);
      expect(await removalEntries(at.open()), "no damaged_sidecar_removed entry").toEqual([]);
      expect(receipt.verified).toBe(false);
      expect(receipt.physicalResidual).toBe(true);
      expect(reasonOf(receipt)).toBe("damaged_sidecar_present");
    });
  }

  it("a parked copy and a live copy of Ana are both removed while the damaged entry stays", async () => {
    const at = await fresh();
    const store = at.open();
    const parked = await store.put({ ...base, orgId: "org-a", content: ANA, tags: [] } as PutInput);
    await store.tombstone(parked.id, { reason: "decay-eviction" });
    const live = await store.put({ ...base, orgId: "org-a", content: `${ANA} live copy`, tags: [] } as PutInput);
    const body = bodies["her id as a whole JSON value"](parked.id);
    await writeFile(at.damaged, body, { mode: 0o600 });
    const receipt = await verifiablyDeleteMemory(at.open(), parked.id, FAST);
    const liveReceipt = await verifiablyDeleteMemory(at.open(), live.id, FAST);
    expect(await at.open().listTombstones(), "the parked copy is gone").toEqual([]);
    expect(await at.open().get(live.id), "the live copy is gone").toBeUndefined();
    expect(await bytesOrRemoved(at.damaged)).toBe(body);
    expect(reasonOf(receipt)).toBe("damaged_sidecar_present");
    expect(reasonOf(liveReceipt)).toBe("damaged_sidecar_present");
    expect(await removalEntries(at.open())).toEqual([]);
  });
});

describe("I2: purge, tombstone, restore and a locked open by a fresh store object delete no damaged entry", () => {
  /** Ana is erased (her id is known to the store as erased), then the damaged file appears, then one tombstone API call runs on a fresh store object. */
  async function afterErase(name: BodyName) {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, orgId: "org-a", content: ANA, tags: ["Ana"] } as PutInput);
    const parked = await store.put({ ...base, orgId: "org-a", content: CY, tags: ["Cy"] } as PutInput);
    await store.tombstone(parked.id, { reason: "decay-eviction" });
    const live = await store.put({ ...base, orgId: "org-a", content: "Cy keeps a second live note", tags: [] } as PutInput);
    expect(await store.delete(ana.id, { redactContent: true })).toBe(true);
    const body = bodies[name](ana.id);
    await writeFile(at.damaged, body, { mode: 0o600 });
    const check = async () => {
      expect(await bytesOrRemoved(at.damaged), "the damaged entry is byte-identical").toBe(body);
      expect(await damagedNames(at.dir)).toEqual([DAMAGED]);
      expect(await removalEntries(at.open()), "no damaged_sidecar_removed entry").toEqual([]);
    };
    return { at, parked, live, check };
  }

  const idBodies: BodyName[] = ["her id as a whole JSON value", "Bo's org-b file that holds her id in metadata.ref", "a mixed-scope file: Bo's complete record, then Ana's cut inside metadata"];
  for (const name of idBodies) {
    it(`purge: a damaged file with ${name} survives purgeTombstones({all:true})`, async () => {
      const { at, check } = await afterErase(name);
      expect(await at.open().purgeTombstones({ all: true })).toBe(1);
      await check();
    });
    it(`tombstone: a damaged file with ${name} survives the tombstone of a live record`, async () => {
      const { at, live, check } = await afterErase(name);
      expect(await at.open().tombstone(live.id, { reason: "decay-eviction" })).toBeDefined();
      await check();
    });
    it(`restore: a damaged file with ${name} survives the restore of a parked record`, async () => {
      const { at, parked, check } = await afterErase(name);
      expect(await at.open().restore(parked.id)).toBeDefined();
      await check();
    });
    it(`locked open: a damaged file with ${name} survives listTombstones on a fresh store object`, async () => {
      const { at, check } = await afterErase(name);
      expect(await at.open().listTombstones()).toHaveLength(1);
      await check();
    });
  }
});

describe("I2: a purge leaves a damaged file that holds the purged parked record's text", () => {
  for (const name of ["parked text", "parked text, scope-less"] as const) {
    it(`a damaged file with ${name} survives purgeTombstones({all:true}); the parked copy is purged`, async () => {
      const at = await fresh();
      const store = at.open();
      const parked = await store.put({ ...base, orgId: "org-a", content: CY, tags: ["Cy"] } as PutInput);
      await store.tombstone(parked.id, { reason: "decay-eviction" });
      const body = name === "parked text" ? `{"tombstones": [{"record": {"content": "${CY}", "tags": ["Cy"]` : `{"note": "${CY.slice(0, 30)}`;
      await writeFile(at.damaged, body, { mode: 0o600 });
      expect(await at.open().purgeTombstones({ all: true })).toBe(1);
      expect(await at.open().listTombstones(), "the parked copy is purged").toEqual([]);
      expect(await bytesOrRemoved(at.damaged), "the damaged entry is byte-identical").toBe(body);
      expect(await removalEntries(at.open()), "no damaged_sidecar_removed entry").toEqual([]);
    });
  }
});

describe("A6 N-4: Bo's org-b damaged file that holds Ana's erased id as a whole JSON value", () => {
  it("survives Ana's erase and every later locked open, by a fresh store object, a tenant and another tenant's view", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, orgId: "org-a", content: ANA, tags: [] } as PutInput);
    const bo = await store.put({ ...base, orgId: "org-b", content: BO, tags: [] } as PutInput);
    const body = `{"tombstones": [{"record": {"id": "mem_bo_9", "orgId": "org-b", "workspaceId": "w", "metadata": {"ref": "${ana.id}", "orgId": "org-b"}`;
    await writeFile(at.damaged, body, { mode: 0o600 });
    expect((await verifiablyDeleteMemory(store, ana.id, FAST)).deleted).toBe(true);
    await at.open().listTombstones();
    await at.open().tombstone(bo.id, { reason: "decay-eviction" });
    const viewB = createTenantScopedMemoryStore(at.open() as unknown as ViewBase, { orgId: "org-b", workspaceId: "w" }, { tenancy: "multi-tenant" });
    await viewB.listTombstones();
    expect(await bytesOrRemoved(at.damaged), "Bo's damaged file is not deleted by Ana's erase or a later locked open").toBe(body);
    expect(await removalEntries(at.open())).toEqual([]);
  });
});

describe("A6 N-5(b): a scope-less or mixed-scope damaged file naming Ana's scope or 24-character prefix", () => {
  for (const name of ["a mixed-scope file: Bo's complete record, then Ana's cut inside metadata", "a scope-less file that holds her 24-character prefix"] as const) {
    it(`${name} is not deleted by a tenant view's erase, and the view's receipt is residual without a path or text`, async () => {
      const at = await fresh();
      const store = at.open();
      const ana = await store.put({ ...base, orgId: "org-a", content: ANA, tags: [] } as PutInput);
      const body = bodies[name](ana.id);
      await writeFile(at.damaged, body, { mode: 0o600 });
      const view = createTenantScopedMemoryStore(store as unknown as ViewBase, tenantA, { tenancy: "multi-tenant" });
      const receipt = await verifiablyDeleteMemory(view, ana.id, FAST);
      expect(receipt.deleted).toBe(true);
      expect(await bytesOrRemoved(at.damaged)).toBe(body);
      expect(receipt.verified).toBe(false);
      expect(reasonOf(receipt)).toBe("damaged_sidecar_present");
      for (const secret of ["damaged-", at.dir, "ERASURE_CANARY", "mem_bo_2"]) expect(JSON.stringify(receipt)).not.toContain(secret);
      expect(await removalEntries(at.open())).toEqual([]);
    });
  }
});

describe("kept r3 guards (P1-1, P1-2, S3-F2) restated for the no-delete rule", () => {
  it("P1-1: a clear sidecar cut inside Ana's text is moved aside by the next locked step and her erase reports the residual", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    await store.tombstone(ana.id, { reason: "decay-eviction" });
    const raw = await readFile(at.sidecar, "utf8");
    await writeFile(at.sidecar, raw.slice(0, raw.indexOf("ERASURE_CANARY_71") - 3), { mode: 0o600 });
    await store.listTombstones();
    const [moved] = await damagedNames(at.dir);
    const held = await bytesOrRemoved(path.join(at.dir, moved!));
    const receipt = await verifiablyDeleteMemory(at.open(), ana.id, FAST);
    expect(receipt.verified).toBe(false);
    expect(reasonOf(receipt)).toBe("damaged_sidecar_present");
    expect(await bytesOrRemoved(path.join(at.dir, moved!)), "the moved-aside file is not deleted by the erase").toBe(held);
  });

  it("P1-2: a tenant view's receipt over a damaged entry carries a flag and a machine reason, no path, no text, no tenant", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, orgId: "org-a", content: ANA, tags: [] } as PutInput);
    await writeFile(at.damaged, bodies["her id as a whole JSON value"](ana.id), { mode: 0o600 });
    const view = createTenantScopedMemoryStore(store as unknown as ViewBase, tenantA, { tenancy: "multi-tenant" });
    const receipt = await verifiablyDeleteMemory(view, ana.id, FAST);
    expect(receipt.physicalResidual).toBe(true);
    expect(reasonOf(receipt)).toBe("damaged_sidecar_present");
    for (const secret of ["damaged-", at.dir, "ERASURE_CANARY", "org-a"]) expect(JSON.stringify(receipt)).not.toContain(secret);
  });

  it("S3-F2: a damaged file of another org that holds the same long text is not deleted by Ana's erase, whatever the org", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, orgId: "org-a", content: ANA, tags: [] } as PutInput);
    const body = `{"tombstones": [{"record": {"id": "mem_cy_1", "orgId": "org-c", "workspaceId": "w", "content": "${ANA}", "tags": []`;
    await writeFile(at.damaged, body, { mode: 0o600 });
    expect(await store.delete(ana.id, { redactContent: true, identity: tenantA } as unknown as DeleteOptions)).toBe(true);
    expect(await bytesOrRemoved(at.damaged)).toBe(body);
    expect(await removalEntries(at.open())).toEqual([]);
  });
});

describe("quarantine is unchanged", () => {
  it("a clear sidecar that does not parse is renamed to <sidecar>.damaged-<16 hex> by the next locked step, mode 0600, bytes kept", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: [] });
    await store.tombstone(ana.id, { reason: "decay-eviction" });
    const raw = await readFile(at.sidecar, "utf8");
    const cut = raw.slice(0, Math.floor(raw.length / 2));
    await writeFile(at.sidecar, cut, { mode: 0o600 });
    await at.open().listTombstones();
    const names = await damagedNames(at.dir);
    expect(names, "one moved-aside file").toHaveLength(1);
    expect(names[0]).toMatch(/^memory\.json\.tombstones\.json\.damaged-[0-9a-f]{16}$/);
    expect(await readFile(path.join(at.dir, names[0]!), "utf8")).toBe(cut);
    expect((await stat(path.join(at.dir, names[0]!))).mode & 0o777).toBe(0o600);
  });

  it("a moved-aside file stays after a later erase of the text it holds, and that erase reports it", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: [] });
    await store.tombstone(ana.id, { reason: "decay-eviction" });
    const raw = await readFile(at.sidecar, "utf8");
    await writeFile(at.sidecar, raw.slice(0, raw.indexOf("ERASURE_CANARY_71") + 5), { mode: 0o600 });
    await at.open().listTombstones();
    const [moved] = await damagedNames(at.dir);
    const held = await readFile(path.join(at.dir, moved!), "latin1");
    expect(held).toContain("Ana waters the ferns");
    const receipt = await verifiablyDeleteMemory(at.open(), ana.id, FAST);
    expect(await bytesOrRemoved(path.join(at.dir, moved!))).toBe(held);
    expect(receipt.verified).toBe(false);
    expect(reasonOf(receipt)).toBe("damaged_sidecar_present");
  });

  it("a sealed store refuses a sidecar that does not parse with MEM_TOMBSTONE_SIDECAR_DAMAGED and creates no file", async () => {
    const at = await fresh({});
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: [] });
    await store.tombstone(ana.id, { reason: "decay-eviction" });
    await writeFile(at.sidecar, "", { mode: 0o600 });
    const before = (await readdir(at.dir)).sort();
    const error = await at.open().put({ ...base, content: BO, tags: [] }).then(() => undefined, (caught: unknown) => caught);
    expect(error).toMatchObject({ code: "MEM_TOMBSTONE_SIDECAR_DAMAGED" });
    expect((await readdir(at.dir)).sort(), "no file is created, none moved").toEqual(before);
    expect(await damagedNames(at.dir)).toEqual([]);
  });

  it("a valid sidecar is not moved by any locked step", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: [] });
    await store.tombstone(ana.id, { reason: "decay-eviction" });
    await at.open().listTombstones();
    await at.open().put({ ...base, content: BO, tags: [] });
    expect(await damagedNames(at.dir)).toEqual([]);
    expect(JSON.parse(await readFile(at.sidecar, "utf8"))).toBeTypeOf("object");
  });
});

describe("source-level guard: the matching helpers that decided deletion are gone", () => {
  it("packages/memory/src/stores/memory-tombstones.ts names none of the removed helpers", async () => {
    const source = await readFile(new URL("./stores/memory-tombstones.ts", import.meta.url), "utf8");
    const present = ["damagedFileVerdict", "damagedTextForms", "removeDamagedSidecars", "isForeignFile", "damagedFileScope", "keepErasureKnowledge", "takeErasureKnowledge"].filter((identifier) => source.includes(identifier));
    expect(present, "identifiers of the removal path still in the source").toEqual([]);
  });
});

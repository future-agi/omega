/**
 * R3 durability line, P1-1, P1-2 and S3-F2 (the independent lens, #14700), as restated by the R4 invariants: a receipt does not say verified while any
 * moved-aside file (`<sidecar>.damaged-<16 hex>`) is present in the store dir, whatever it holds or names (I1); an erase leaves every such file
 * byte-identical and publishes no removal operation (I2); the live and parked copies are removed all the same (A2); a tenant view's receipt reports the
 * residual as one store-wide flag and a machine reason, with no path and no text, and is no id-existence oracle. Only the operator's
 * clearDamagedSidecars removes a moved-aside file, after which a later erase can verify.
 * Synthetic fixtures (Ana, Bo, Cy); canaries ERASURE_CANARY_<n>.
 */
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore, clearDamagedSidecars } from "./stores/memory.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const ANA = "Ana waters the ferns ERASURE_CANARY_91";
const BO = "Bo keeps the spare key ERASURE_CANARY_92";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const tenant = { orgId: "org-a", workspaceId: "w" };

async function fresh(options: object = { encryption: false }) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-r3-damaged-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  return { dir, file, sidecar: `${file}.tombstones.json`, open: () => new FileMemoryStore(file, { embedder: null, ...options } as never) };
}
/** The text of a file, or "(removed)" when an erase deleted it, so a deleted file fails with a readable message. */
const textOrRemoved = async (file: string): Promise<string> => readFile(file, "utf8").catch(() => "(removed)");
/** The machine reason a receipt gives for a physical residual (read through a cast: the field is part of the fix). */
const reasonOf = (receipt: object): unknown => (receipt as { physicalResidualReason?: unknown }).physicalResidualReason;
const DAMAGED_REASON = "damaged_sidecar_present";
const removalOperations = async (store: FileMemoryStore) => (await store.listOperations()).filter((operation) => operation.metadata?.op === "damaged_sidecar_removed");
const damagedNames = async (dir: string) => (await readdir(dir)).filter((name) => /\.tombstones\.json\.damaged-[0-9a-f]{16}$/.test(name)).sort();
const everyFileHolds = async (dir: string, needle: string): Promise<string[]> => {
  const held: string[] = [];
  for (const name of await readdir(dir)) if (name !== "memory.json" && (await readFile(path.join(dir, name)).catch(() => Buffer.alloc(0))).includes(needle)) held.push(name);
  return held;
};

describe("R3-P1-1: a sidecar cut before its id leaves a residual the receipt reports", () => {
  for (const cut of ["before-id", "mid-content"] as const) {
    it(`a clear sidecar cut ${cut} is moved aside holding Ana's text; her verifiable erase is not verified`, async () => {
      const at = await fresh();
      const store = at.open();
      const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
      await store.tombstone(ana.id, { reason: "decay-eviction" });
      const raw = await readFile(at.sidecar, "utf8");
      const keep = cut === "before-id" ? raw.indexOf(`"id"`) : raw.indexOf("ERASURE_CANARY_91") - 3; // the id is written after the content: both cuts leave the text and lose the id
      expect(keep).toBeGreaterThan(0);
      await writeFile(at.sidecar, raw.slice(0, keep), { mode: 0o600 });
      await store.listTombstones(); // the locked step moves it aside
      const [moved] = await damagedNames(at.dir);
      expect(await readFile(path.join(at.dir, moved!), "utf8")).not.toContain(ana.id);
      expect(await readFile(path.join(at.dir, moved!), "utf8")).toContain(cut === "before-id" ? "ERASURE_CANARY_91" : "Ana waters");
      const receipt = await verifiablyDeleteMemory(at.open(), ana.id, FAST);
      expect(receipt.verified).toBe(false);
      expect(receipt.physicalResidual).toBe(true);
      expect(typeof reasonOf(receipt)).toBe("string");
      expect(JSON.stringify(receipt)).not.toContain("damaged-");
      expect(JSON.stringify(receipt)).not.toContain(at.dir);
      expect(JSON.stringify(receipt)).not.toContain("ERASURE_CANARY");
    });
  }

  it("an id the store never held, beside a moved-aside file of unknown text, is not verified either", async () => {
    const at = await fresh();
    const store = at.open();
    await writeFile(`${at.sidecar}.damaged-0123456789abcdef`, `{"tombstones": [{"record": {"content": "${BO}"`, { mode: 0o600 });
    const receipt = await verifiablyDeleteMemory(store, "mem_not_held", FAST);
    expect(receipt.verified).toBe(false);
    expect(receipt.physicalResidual).toBe(true);
  });

  it("a moved-aside file that holds neither the id nor any known text of a live record still makes the receipt unverified, and the file is kept", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    const aside = `${at.sidecar}.damaged-0123456789abcdef`;
    const body = `{"tombstones": [{"record": {"content": "${BO}"`;
    await writeFile(aside, body, { mode: 0o600 });
    const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
    expect(receipt.deleted).toBe(true);
    expect(await store.get(ana.id)).toBeUndefined();
    expect(receipt.verified).toBe(false);
    expect(receipt.physicalResidual).toBe(true);
    expect(reasonOf(receipt)).toBe(DAMAGED_REASON);
    expect(await textOrRemoved(aside)).toBe(body);
    expect(await damagedNames(at.dir)).toEqual(["memory.json.tombstones.json.damaged-0123456789abcdef"]);
    for (const secret of ["damaged-", at.dir, "ERASURE_CANARY"]) expect(JSON.stringify(receipt)).not.toContain(secret);
  });
});

describe("R3-P1-2: a tenant view's receipt reports the moved-aside residual of its own id", () => {
  async function parkedAnaBehindView() {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, orgId: "org-a", content: ANA, tags: ["Ana"] } as never);
    const view = createTenantScopedMemoryStore(store as never, tenant, { tenancy: "multi-tenant" });
    return { at, store, view, ana };
  }

  it("a file moved aside that holds Ana's id and text makes the view's receipt unverified, with a flag and no path", async () => {
    const { at, view, ana } = await parkedAnaBehindView();
    const redact = (view as unknown as { redactMemoryOperations(id: string, options?: object): Promise<number> }).redactMemoryOperations;
    (view as unknown as { redactMemoryOperations: unknown }).redactMemoryOperations = async (id: string, options?: object) => {
      const count = await redact(id, options);
      await writeFile(`${at.sidecar}.damaged-aaaaaaaaaaaaaaaa`, `{"tombstones": [{"record": {"id": "${ana.id}", "orgId": "org-a", "content": "${ANA}"`, { mode: 0o600 }); // appears after the erase, before the receipt re-reads
      return count;
    };
    const receipt = await verifiablyDeleteMemory(view, ana.id, FAST);
    expect(receipt.deleted).toBe(true);
    expect(receipt.verified).toBe(false);
    expect(receipt.physicalResidual).toBe(true);
    expect(typeof reasonOf(receipt)).toBe("string");
    for (const secret of ["damaged-", at.dir, "ERASURE_CANARY"]) expect(JSON.stringify(receipt)).not.toContain(secret);
  });

  it("a file moved aside that holds Ana's id and text is kept by the view's erase of her parked copy: the parked copy is erased, the receipt is unverified", async () => {
    const { at, store, view, ana } = await parkedAnaBehindView();
    await store.tombstone(ana.id, { reason: "decay-eviction", identity: tenant } as never);
    const aside = `${at.sidecar}.damaged-bbbbbbbbbbbbbbbb`;
    const body = `{"tombstones": [{"record": {"id": "${ana.id}", "orgId": "org-a", "content": "${ANA}"`;
    await writeFile(aside, body, { mode: 0o600 });
    const receipt = await verifiablyDeleteMemory(view, ana.id, FAST);
    expect(receipt.deleted).toBe(true);
    expect(receipt.verified).toBe(false);
    expect(receipt.physicalResidual).toBe(true);
    expect(reasonOf(receipt)).toBe(DAMAGED_REASON);
    expect(await textOrRemoved(aside)).toBe(body);
    expect(await removalOperations(store)).toEqual([]);
    expect(await everyFileHolds(at.dir, "ERASURE_CANARY_91")).toEqual([path.basename(aside)]); // the parked copy is gone from every file but the kept one
    for (const secret of ["damaged-", at.dir, "ERASURE_CANARY", aside]) expect(JSON.stringify(receipt)).not.toContain(secret);
  });

  it("another org's view gets the receipt of an unknown id, whatever moved-aside files exist: no oracle", async () => {
    const { at, store, ana } = await parkedAnaBehindView();
    await store.tombstone(ana.id, { reason: "decay-eviction", identity: tenant } as never);
    await writeFile(`${at.sidecar}.damaged-cccccccccccccccc`, `{"tombstones": [{"record": {"id": "${ana.id}", "orgId": "org-a"`, { mode: 0o600 });
    const other = createTenantScopedMemoryStore(store as never, { orgId: "org-b", workspaceId: "w" }, { tenancy: "multi-tenant" });
    const foreign = await verifiablyDeleteMemory(other, ana.id, FAST);
    const unknown = await verifiablyDeleteMemory(other, "mem_unknown_to_everyone", FAST);
    const shape = (receipt: Awaited<ReturnType<typeof verifiablyDeleteMemory>>) => ({ ...receipt, recordId: "x", deletedAt: "t" });
    expect(shape(foreign)).toEqual(shape(unknown)); // the same view gets one receipt for another org's id and for an id the store did not hold
    expect(foreign.verified).toBe(false);
    expect(foreign.physicalResidual).toBe(true);
    expect(reasonOf(foreign)).toBe(DAMAGED_REASON);
    expect(reasonOf(foreign)).toBe(reasonOf(unknown));
    expect(await damagedNames(at.dir)).toEqual(["memory.json.tombstones.json.damaged-cccccccccccccccc"]); // another org's erase deletes nothing of it
    expect(await store.listTombstones()).toHaveLength(1); // and leaves org-a's parked copy alone
  });
});

describe("R3-S3-F2: an erase keeps every moved-aside file, whatever org, workspace, id or text it names", () => {
  it("a moved-aside file of another org that shares only a short tag with Ana survives her erase", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, orgId: "org-a", content: ANA, tags: ["garden"] } as never);
    const bos = `${at.sidecar}.damaged-dddddddddddddddd`;
    const body = `{"tombstones": [{"record": {"id": "mem_bo", "orgId": "org-b", "workspaceId": "w", "content": "${BO}", "tags": ["garden"]`;
    await writeFile(bos, body, { mode: 0o600 });
    expect(await store.delete(ana.id, { redactContent: true, identity: tenant } as never)).toBe(true);
    expect(await textOrRemoved(bos)).toBe(body);
  });

  it("a moved-aside file of another org that holds the same long text survives: the org is applied before any match", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, orgId: "org-a", content: ANA, tags: [] } as never);
    const cys = `${at.sidecar}.damaged-eeeeeeeeeeeeeeee`;
    const body = `{"tombstones": [{"record": {"id": "mem_cy", "orgId": "org-c", "workspaceId": "w", "content": "${ANA}", "tags": []`;
    await writeFile(cys, body, { mode: 0o600 });
    expect(await store.delete(ana.id, { redactContent: true, identity: tenant } as never)).toBe(true);
    expect(await textOrRemoved(cys)).toBe(body);
  });

  it("a file of another workspace of the same org survives too", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, orgId: "org-a", content: ANA, tags: [] } as never);
    const other = `${at.sidecar}.damaged-ffffffffffffffff`;
    const body = `{"tombstones": [{"record": {"id": "mem_other", "orgId": "org-a", "workspaceId": "w2", "content": "${ANA}", "tags": []`;
    await writeFile(other, body, { mode: 0o600 });
    expect(await store.delete(ana.id, { redactContent: true, identity: tenant } as never)).toBe(true);
    expect(await textOrRemoved(other)).toBe(body);
  });

  it("a file with no org that matches only on a short tag or short content is kept and reported as a residual", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: "short note", tags: ["garden"] });
    const keep = `${at.sidecar}.damaged-1111111111111111`;
    const body = `{"tombstones": [{"record": {"content": "unrelated words", "tags": ["garden"]`;
    await writeFile(keep, body, { mode: 0o600 });
    const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
    expect(await textOrRemoved(keep)).toBe(body);
    expect(receipt.verified).toBe(false);
    expect(receipt.physicalResidual).toBe(true);
  });

  it("a file that holds the erased id and a file of her text with no org are both kept byte-identical; the erase still removes her, and the receipt is unverified", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    const byId = `${at.sidecar}.damaged-2222222222222222`;
    const byText = `${at.sidecar}.damaged-3333333333333333`;
    const idBody = `{"id": "${ana.id}"`;
    const textBody = `{"content": "${ANA}"`;
    await writeFile(byId, idBody, { mode: 0o600 });
    await writeFile(byText, textBody, { mode: 0o600 });
    const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
    expect(receipt.deleted).toBe(true);
    expect(await store.get(ana.id)).toBeUndefined();
    expect(receipt.verified).toBe(false);
    expect(receipt.physicalResidual).toBe(true);
    expect(reasonOf(receipt)).toBe(DAMAGED_REASON);
    expect(await textOrRemoved(byId)).toBe(idBody);
    expect(await textOrRemoved(byText)).toBe(textBody);
    expect(await removalOperations(at.open())).toEqual([]);
    expect(await damagedNames(at.dir)).toEqual(["memory.json.tombstones.json.damaged-2222222222222222", "memory.json.tombstones.json.damaged-3333333333333333"]);
    for (const secret of ["damaged-", at.dir, "ERASURE_CANARY"]) expect(JSON.stringify(receipt)).not.toContain(secret);
  });

  it("after the operator clears the moved-aside files, a later erase of a record of the same store verifies", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    await writeFile(`${at.sidecar}.damaged-2222222222222222`, `{"id": "${ana.id}"`, { mode: 0o600 });
    await writeFile(`${at.sidecar}.damaged-3333333333333333`, `{"content": "${ANA}"`, { mode: 0o600 });
    expect((await verifiablyDeleteMemory(store, ana.id, FAST)).verified).toBe(false);
    await clearDamagedSidecars(store, { actorKind: "operator" });
    expect(await damagedNames(at.dir)).toEqual([]);
    const bo = await store.put({ ...base, content: BO, tags: ["Bo"] });
    const receipt = await verifiablyDeleteMemory(store, bo.id, FAST);
    expect(receipt.verified).toBe(true);
    expect(receipt.physicalResidual).toBe(false);
  });
});

describe("R3-S4-F2b: the retained redacted record.put keeps no plain content digest", () => {
  // Skipped, reason "keyed-digests round": memory-audit-digests.ts and memory-operation-chain.ts belong to lane/omega-memory/keyed-digests, which keys these digests. Handed off.
  it.skip("keyed-digests round: the redacted record.put of an erased record keeps no plain afterSha256 of its content", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: [] });
    const plain = (await import("node:crypto")).createHash("sha256");
    expect(await store.delete(ana.id, { redactContent: true })).toBe(true);
    const digests = (await store.listOperations()).map((operation) => operation.metadata?.afterSha256).filter((value) => typeof value === "string");
    expect(digests).not.toContain(plain.update(JSON.stringify(ANA)).digest("hex"));
    expect(digests.every((value) => value !== "plain")).toBe(true);
  });
});

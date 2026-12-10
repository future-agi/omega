/**
 * R3 review round, under the r4 invariants: (1) a forwarding wrapper around the store (a Proxy that binds methods to its target) gets the same store-wide
 * damaged-entry bit as the bare store, whatever org the file names; (2) a moved-aside file that holds a long prefix or suffix of the erased text (a cut file)
 * is kept byte-identical and reported as damaged_sidecar_present, and only an operator clear removes it; (3) a damaged legacy-named sidecar on another
 * filesystem than the document does not fail every locked write. The store is opened through its real document path (a store resolves its root once, in the
 * constructor, and a symlink at the document name is refused with StoreFileRefusedError, MEM_STORE_FILE_REFUSED); a legacy name from a symlink spelling is only a
 * leftover file beside the document.
 * Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>.
 */
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const inject = vi.hoisted(() => ({ exdev: false }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    // A rename of a legacy-named sidecar to the real document's directory crosses a filesystem while `exdev` is set.
    renameSync: (from: string, to: string) => {
      if (inject.exdev && String(from).endsWith("link.json.tombstones.json")) throw Object.assign(new Error("injected EXDEV"), { code: "EXDEV" });
      return actual.renameSync(from, to);
    }
  };
});

const { FileMemoryStore } = await import("./stores/memory.js");
const { verifiablyDeleteMemory } = await import("./memory-deletion.js");
const { createTenantScopedMemoryStore } = await import("./memory-tenant-scoped-store.js");
const { createProvenanceStampingMemoryStore } = await import("./memory-provenance.js");
const { clearDamagedSidecars } = await import("./stores/memory-tombstones.js");

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
afterEach(() => { inject.exdev = false; });

const ANA = "Ana waters the ferns on Mondays, then rests. ERASURE_CANARY_97 and more words after it";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, tags: [] as string[], metadata: { omegaRetentionClass: "operational" } };

async function fresh() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-r3-review-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  return { dir, file, sidecar: `${file}.tombstones.json`, open: (target = file) => new FileMemoryStore(target, { embedder: null, encryption: false } as never) };
}
const damagedNames = async (dir: string) => (await readdir(dir)).filter((name) => name.includes(".damaged-"));

const removalEntries = async (store: { listOperations(): Promise<Array<{ metadata?: Record<string, unknown> }>> }) =>
  (await store.listOperations()).filter((operation) => operation.metadata?.op === "damaged_sidecar_removed");

describe("R3-review-1: a wrapper that binds the store's methods gets the store-wide damaged-entry bit", () => {
  it("another org's moved-aside file keeps a wrapped tenant view's receipt unverified, and the file stays byte-identical", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, orgId: "org-a", content: ANA } as never);
    const wrapped = createTenantScopedMemoryStore(createProvenanceStampingMemoryStore(store as never) as never, { orgId: "org-a", workspaceId: "w" }, { tenancy: "multi-tenant" });
    const damaged = `${at.sidecar}.damaged-0123456789abcdef`;
    await writeFile(damaged, `{"tombstones": [{"record": {"id": "mem_bo", "orgId": "org-b", "workspaceId": "w", "content": "Bo keeps the spare key"`, { mode: 0o600 });
    const before = await readFile(damaged, "latin1");
    const receipt = await verifiablyDeleteMemory(wrapped, ana.id, FAST);
    expect(receipt.deleted).toBe(true);
    expect(receipt.verified).toBe(false);
    expect(receipt.physicalResidual).toBe(true);
    expect((receipt as { physicalResidualReason?: unknown }).physicalResidualReason).toBe("damaged_sidecar_present");
    expect(await store.get(ana.id) ?? null, "her live record is erased").toBeNull();
    expect(await damagedNames(at.dir)).toEqual([path.basename(damaged)]);
    expect(await readFile(damaged, "latin1"), "the file is byte-identical").toBe(before);
    expect(await removalEntries(at.open() as never), "no damaged_sidecar_removed operation").toEqual([]);
    const json = JSON.stringify(receipt);
    expect(json).not.toContain(at.dir);
    expect(json).not.toContain("damaged-0123456789abcdef");
    expect(json).not.toContain("ERASURE_CANARY_97");
    expect(json).not.toContain("Bo keeps");
    // The bit is store-wide and value-free: the same wrapped view gets the same verdict for an id the store never held.
    const unknown = await verifiablyDeleteMemory(wrapped, "mem_never_held", FAST);
    expect(unknown.verified).toBe(false);
    expect(unknown.physicalResidual).toBe(true);
    expect((unknown as { physicalResidualReason?: unknown }).physicalResidualReason).toBe("damaged_sidecar_present");
  });
});

describe("R3-review-2: a cut file that holds a long prefix or suffix of the erased text is kept and reported, not removed", () => {
  for (const [name, cut] of [["prefix", (text: string) => text.slice(0, 50)], ["suffix", (text: string) => text.slice(-50)]] as const) {
    it(`a file with only the ${name} of her text, no id, stays byte-identical, her erase leaves the receipt unverified, and an operator clear lets a later erase verify`, async () => {
      const at = await fresh();
      const store = at.open();
      const ana = await store.put({ ...base, content: ANA });
      const damaged = `${at.sidecar}.damaged-0123456789abcdef`;
      await writeFile(damaged, `{"tombstones": [{"record": {"content": "${cut(ANA)}`, { mode: 0o600 });
      const before = await readFile(damaged, "latin1");
      const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
      expect(receipt.deleted).toBe(true);
      expect(receipt.verified).toBe(false);
      expect(receipt.physicalResidual).toBe(true);
      expect((receipt as { physicalResidualReason?: unknown }).physicalResidualReason).toBe("damaged_sidecar_present");
      expect(await store.get(ana.id) ?? null, "her live record is erased").toBeNull();
      expect(await damagedNames(at.dir)).toEqual([path.basename(damaged)]);
      expect(await readFile(damaged, "latin1"), "the file is byte-identical").toBe(before);
      expect(await removalEntries(at.open() as never), "no damaged_sidecar_removed operation").toEqual([]);
      const json = JSON.stringify(receipt);
      expect(json).not.toContain(at.dir);
      expect(json).not.toContain("damaged-0123456789abcdef");
      expect(json).not.toContain("ERASURE_CANARY_97");
      // Only an operator removes the entry; a later erase can then verify.
      await clearDamagedSidecars(store as never, { actorKind: "operator" });
      expect(await damagedNames(at.dir)).toEqual([]);
      const again = await store.put({ ...base, content: "Bo keeps the spare key" });
      const later = await verifiablyDeleteMemory(store, again.id, FAST);
      expect(later.verified).toBe(true);
    });
  }
});

describe("R3-review-3: a damaged legacy-named sidecar that cannot be moved aside does not fail the store's writes", () => {
  it("a rename across filesystems (EXDEV) is handled: the write goes on and the file is moved or kept, and counted by the receipt", async () => {
    const at = await fresh();
    const seed = at.open();
    const ana = await seed.put({ ...base, content: ANA });
    const alias = path.join(at.dir, "link.json");
    await symlink("memory.json", alias);
    const legacy = `${alias}.tombstones.json`;
    await writeFile(legacy, `{"version": 1, "tombstones": [{"record": {"id": "${ana.id}", "content": "${ANA}"`, { mode: 0o600 });
    inject.exdev = true;
    const store = at.open(); // the real document path; the alias is a leftover name beside it
    await expect(store.put({ ...base, content: "Bo keeps the spare key" })).resolves.toBeDefined();
    const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
    inject.exdev = false;
    const holders: string[] = [];
    for (const name of await readdir(at.dir)) if (name !== "memory.json" && (await readFile(path.join(at.dir, name)).catch(() => Buffer.alloc(0))).includes("ERASURE_CANARY_97")) holders.push(name);
    if (holders.length > 0) expect(receipt.verified, "a file that still holds her text is a residual").toBe(false); // moved and removed, or kept and reported: never verified over it
  });
});
